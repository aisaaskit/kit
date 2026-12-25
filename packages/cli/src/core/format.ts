import type { CommandResult } from './envelope.js'

export interface FormatHumanOptions {
  color?: boolean
  maxWidth?: number
}

interface Palette {
  bold: (s: string) => string
  dim: (s: string) => string
  green: (s: string) => string
  red: (s: string) => string
  yellow: (s: string) => string
  cyan: (s: string) => string
}

function createPalette(enabled: boolean): Palette {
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

function shouldUseColor(opt?: boolean): boolean {
  if (typeof opt === 'boolean') return opt
  if (process.env.NO_COLOR !== undefined) return false
  if (process.env.FORCE_COLOR === '1') return true
  return Boolean(process.stdout?.isTTY)
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, '')
}

function charDisplayWidth(codePoint: number): number {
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

function displayWidth(str: string): number {
  const plain = stripAnsi(str)
  let width = 0
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0
    width += charDisplayWidth(cp)
  }
  return width
}

function truncateText(str: string, maxWidth: number): string {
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

function padEndDisplay(str: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - displayWidth(str))
  return str + ' '.repeat(pad)
}

function wrapTextDisplay(str: string, maxWidth: number): string[] {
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
      // Very long unbroken token (e.g. long path/URL or CJK run): split by display width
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

function resolveTerminalMaxWidth(explicitMaxWidth?: number): number | undefined {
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

function renderTable(
  headers: string[],
  rows: string[][],
  p: Palette,
  opts?: { maxColWidth?: number; indent?: string; maxWidth?: number },
): string[] {
  const maxCol = opts?.maxColWidth ?? 48
  const indent = opts?.indent ?? ''
  if (rows.length === 0) {
    return [`${indent}${p.dim('(none)')}`]
  }
  const lastIdx = headers.length - 1
  // Never truncate the final column (SUMMARY / DESCRIPTION / DETAIL / LOCAL DIR); keep full text!
  const clippedRows = rows.map((row) =>
    headers.map((_, idx) =>
      idx === lastIdx ? (row[idx] ?? '') : truncateText(row[idx] ?? '', maxCol),
    ),
  )
  const widths = headers.map((h, idx) => {
    let w = displayWidth(h)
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
  const sepLastWidth = termWidth
    ? Math.max(displayWidth(headers[lastIdx]), Math.min(widths[lastIdx], Math.max(12, termWidth - prefixWidth)))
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isScalarOrScalarArray(val: unknown): boolean {
  if (val === null || val === undefined) return true
  if (typeof val !== 'object') return true
  if (Array.isArray(val)) {
    return val.every((x) => x === null || x === undefined || typeof x !== 'object')
  }
  return false
}

const COMPACT_OBJECT_KEY_PRIORITY = [
  'id',
  'name',
  'status',
  'verdict',
  'state',
  'enabled',
  'connected',
  'model',
  'provider',
  'url',
  'endpoint',
  'free',
  'available',
  'used',
  'active',
  'limit',
  'max',
  'count',
  'total',
  'version',
]

function formatCompactArray(arr: unknown[], maxItems = 3): string {
  if (arr.length === 0) return '(none)'
  if (arr.every((x) => x === null || x === undefined || typeof x !== 'object')) {
    const shown = arr.slice(0, maxItems).map((x) => String(x)).join(', ')
    return arr.length > maxItems ? `${shown} (+${arr.length - maxItems})` : shown
  }
  const labels = arr
    .map((item) => {
      if (!isPlainObject(item)) return null
      for (const k of ['id', 'agent_id', 'name', 'role', 'tool', 'command', 'service']) {
        if (typeof item[k] === 'string' && item[k]) return String(item[k])
      }
      return null
    })
    .filter((x): x is string => x !== null)
  if (labels.length === arr.length && labels.length > 0) {
    const shown = labels.slice(0, maxItems).join(', ')
    return labels.length > maxItems ? `${shown} (+${labels.length - maxItems})` : shown
  }
  return `${arr.length} items`
}

function formatScalar(v: unknown): string {
  if (v === null || v === undefined) return '-'
  if (typeof v === 'boolean') return v ? 'yes' : 'no'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') return v.length === 0 ? '-' : v
  if (Array.isArray(v)) {
    if (v.length === 0) return '(none)'
    if (v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) {
      return v.map((x) => String(x)).join(', ')
    }
    return formatCompactArray(v)
  }
  if (isPlainObject(v)) {
    const entries = Object.entries(v)
    if (entries.length === 0) return '{}'
    if (typeof v.kind === 'string' && typeof v.from === 'string' && typeof v.to === 'string') {
      return `${v.kind}: ${v.from} -> ${v.to}`
    }
    if (typeof v.id === 'string' && typeof v.kind === 'string') {
      return `${v.id} (${v.kind})`
    }
    // Shallow object of scalars only (e.g. { used: 1, max: 4 })
    if (entries.length <= 4 && entries.every(([, val]) => !isPlainObject(val) && !Array.isArray(val))) {
      return entries.map(([k, val]) => `${k}=${formatScalar(val)}`).join(', ')
    }
    // Shallow object of scalars and/or scalar arrays (e.g. skill triggers/requires)
    if (entries.length <= 4 && entries.every(([, val]) => isScalarOrScalarArray(val))) {
      const parts: string[] = []
      for (const [k, val] of entries) {
        if (Array.isArray(val)) {
          if (val.length === 0) continue
          parts.push(`${k}: ${formatCompactArray(val, 3)}`)
        } else if (val !== null && val !== undefined && val !== '') {
          parts.push(`${k}=${formatScalar(val)}`)
        }
      }
      return parts.length > 0 ? parts.join('; ') : '(none)'
    }
    // Larger or nested object: summarize prioritized keys compactly instead of opaque "{N fields}"
    const sorted = [...entries].sort(([ka], [kb]) => {
      const ia = COMPACT_OBJECT_KEY_PRIORITY.indexOf(ka)
      const ib = COMPACT_OBJECT_KEY_PRIORITY.indexOf(kb)
      if (ia !== -1 && ib !== -1) return ia - ib
      if (ia !== -1) return -1
      if (ib !== -1) return 1
      return 0
    })
    const summaryParts: string[] = []
    for (const [k, val] of sorted) {
      if (summaryParts.length >= 3) break
      if (val === null || val === undefined || val === '') continue
      if (Array.isArray(val)) {
        if (val.length === 0) continue
        summaryParts.push(`${k}: ${formatCompactArray(val, 2)}`)
      } else if (isPlainObject(val)) {
        const subEntries = Object.entries(val).filter(([, sv]) => sv !== null && sv !== undefined && !isPlainObject(sv) && !Array.isArray(sv))
        if (subEntries.length > 0) {
          summaryParts.push(`${k}(${subEntries.slice(0, 2).map(([sk, sv]) => `${sk}=${String(sv)}`).join(',')})`)
        }
      } else {
        summaryParts.push(`${k}=${formatScalar(val)}`)
      }
    }
    if (summaryParts.length > 0) {
      const remaining = entries.length - summaryParts.length
      return remaining > 0 ? `${summaryParts.join(', ')} (+${remaining})` : summaryParts.join(', ')
    }
    return `{${entries.length} fields}`
  }
  return String(v)
}

function formatStatusCell(val: unknown, p: Palette): string {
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
    ].includes(low)
  ) {
    return p.yellow(s)
  }
  return s
}

function formatEffects(effects: unknown): string {
  if (!isPlainObject(effects)) return '-'
  const parts: string[] = []
  if (effects.local && effects.local !== 'none') parts.push(`local:${effects.local}`)
  if (effects.remote && effects.remote !== 'none') parts.push(`remote:${effects.remote}`)
  return parts.length > 0 ? parts.join(', ') : 'read-only'
}

const FRIENDLY_SERVICE_SUMMARIES: Record<string, string> = {
  growth: 'Portfolio audit, 8D project diagnosis, breakdowns, funnels, economics, SEO, experiments, distributions, and promotion',
  ops: 'Operations work orders (tickets), claim leases, handoffs, and durable operational memory',
  patrol: 'Autonomous patrol daemon, pipeline runs, LoopLogs, agent worker pool/locks, evals, and evolution',
  game: 'Mini-game portal scaffolding, CN platform policies (WeChat/Douyin/XHS), and packaging',
  ml: 'Vertical 3-5B dataset curation, rule parity sync, fine-tuning, and 4-tier routing',
}

const CATALOG_GROUPS: ReadonlyArray<{ title: string; services: readonly string[] }> = [
  { title: 'CONSOLE & ACCESS', services: ['console', 'workspace'] },
  { title: 'DISCOVERY', services: ['discover'] },
  { title: 'BUILD & SHIP', services: ['project', 'db', 'env', 'deploy', 'qa'] },
  { title: 'AI, OPS & GROWTH', services: ['ai', 'ops', 'growth', 'patrol'] },
  { title: 'AGENT META', services: ['skill', 'mcp', 'plugin', 'schema'] },
]

const VERTICAL_PLUGIN_SERVICES = new Set(['game', 'ml'])

function resolveFriendlySummary(serviceName: string, rawSummary: string): string {
  if (rawSummary.startsWith('Plugin service "') && FRIENDLY_SERVICE_SUMMARIES[serviceName]) {
    return FRIENDLY_SERVICE_SUMMARIES[serviceName]
  }
  return rawSummary
}

function renderCatalog(catalog: Record<string, unknown>, p: Palette, header?: { cli_version?: unknown; cli_api?: unknown; usage?: unknown }): string[] {
  const lines: string[] = []
  const version = String(header?.cli_version ?? catalog.cli_version ?? '')
  const api = String(header?.cli_api ?? catalog.cli_api ?? '')
  lines.push(p.bold(`AISaaS CLI${version ? ` v${version}` : ''}${api ? ` (api ${api})` : ''}`))
  if (header?.usage) {
    lines.push(`Usage: ${p.cyan(String(header.usage))}`)
  }

  const services = Array.isArray(catalog.services) ? catalog.services.filter(isPlainObject) : []
  const byName = new Map<string, Record<string, unknown>>()
  for (const s of services) {
    byName.set(String(s.service ?? ''), s)
  }

  if (byName.has('base')) {
    const baseEntry = byName.get('base')
    const baseShortcuts =
      Array.isArray(baseEntry?.groups) && baseEntry.groups.length > 0
        ? baseEntry.groups.map(String).join(', ')
        : 'login, logout, whoami, doctor, config, update, version'
    lines.push('')
    lines.push(p.bold('QUICK COMMANDS'))
    lines.push(`  ${p.cyan(baseShortcuts)}  ${p.dim('(top-level shortcuts)')}`)
  }

  const placed = new Set<string>(['base'])
  for (const group of CATALOG_GROUPS) {
    const matched = group.services
      .map((name) => byName.get(name))
      .filter((s): s is Record<string, unknown> => Boolean(s))
    if (matched.length === 0) continue
    for (const s of matched) placed.add(String(s.service ?? ''))
    lines.push('')
    lines.push(p.bold(group.title))
    const rows = matched.map((s) => {
      const name = String(s.service ?? '')
      return [
        p.cyan(name),
        String(s.command_count ?? ''),
        resolveFriendlySummary(name, String(s.summary ?? '')),
      ]
    })
    lines.push(...renderTable(['DOMAIN', 'CMDS', 'SUMMARY'], rows, p, { maxColWidth: 72, indent: '  ' }))
  }

  const verticals = services.filter((s) => VERTICAL_PLUGIN_SERVICES.has(String(s.service ?? '')))
  for (const v of verticals) placed.add(String(v.service ?? ''))
  if (verticals.length > 0) {
    const summaryInline = verticals
      .map((v) => `${p.cyan(String(v.service))} ${p.dim(`(${String(v.command_count ?? 0)} cmds)`)}`)
      .join(', ')
    lines.push('')
    lines.push(`${p.bold('VERTICAL PLUGINS')}  ${summaryInline}  ${p.dim('— run `aisaaskit <plugin> --help` to expand')}`)
  }

  const extras = services.filter((s) => !placed.has(String(s.service ?? '')))
  if (extras.length > 0) {
    lines.push('')
    lines.push(p.bold('OTHER PLUGINS'))
    const rows = extras.map((s) => {
      const name = String(s.service ?? '')
      return [
        p.cyan(name),
        String(s.command_count ?? ''),
        resolveFriendlySummary(name, String(s.summary ?? '')),
      ]
    })
    lines.push(...renderTable(['SERVICE', 'CMDS', 'SUMMARY'], rows, p, { maxColWidth: 72, indent: '  ' }))
  }

  lines.push('')
  lines.push(p.dim('Tip: Run `aisaaskit <service> --help` or `aisaaskit schema <service>` to explore commands.'))
  lines.push(p.dim('     Pass `--json` or `--format jsonl` for machine-readable output.'))
  return lines
}

function renderServiceSchema(data: Record<string, unknown>, p: Palette): string[] {
  const service = String(data.service ?? '')
  const lines: string[] = [
    `${p.bold(`aisaaskit ${service}`)} ${p.dim(`(${String(data.owner ?? 'builtin')})`)}`,
  ]
  if (data.summary) lines.push(String(data.summary))
  lines.push('')
  const groups = Array.isArray(data.groups) ? data.groups : []
  const rows: string[][] = []
  for (const g of groups) {
    if (!isPlainObject(g) || !Array.isArray(g.commands)) continue
    for (const cmd of g.commands) {
      if (!isPlainObject(cmd)) continue
      rows.push([
        p.cyan(String(cmd.path ?? cmd.id ?? '')),
        String(cmd.risk ?? ''),
        formatEffects(cmd.effects),
        String(cmd.summary ?? ''),
      ])
    }
  }
  lines.push(...renderTable(['COMMAND', 'RISK', 'EFFECTS', 'SUMMARY'], rows, p, { maxColWidth: 56 }))
  lines.push('')
  lines.push(p.dim(`Tip: Run \`aisaaskit ${service} <command> --help\` for flags and examples.`))
  return lines
}

function renderResourceSchema(data: Record<string, unknown>, p: Palette): string[] {
  const resource = String(data.resource ?? data.service ?? '')
  const lines: string[] = [p.bold(`aisaaskit ${resource}`), '']
  const commands = Array.isArray(data.commands) ? data.commands : []
  const rows = commands.filter(isPlainObject).map((cmd) => [
    p.cyan(String(cmd.path ?? cmd.id ?? '')),
    String(cmd.risk ?? ''),
    formatEffects(cmd.effects),
    String(cmd.summary ?? ''),
  ])
  lines.push(...renderTable(['COMMAND', 'RISK', 'EFFECTS', 'SUMMARY'], rows, p, { maxColWidth: 56 }))
  return lines
}

function renderCommandSpec(spec: Record<string, unknown>, p: Palette): string[] {
  const pathStr = Array.isArray(spec.path) ? spec.path.join(' ') : String(spec.id ?? '')
  const lines: string[] = [
    p.bold(`aisaaskit ${pathStr}`),
  ]
  if (spec.summary) lines.push(String(spec.summary))
  lines.push(
    p.dim(
      `id: ${String(spec.id ?? '')}  risk: ${String(spec.risk ?? '-')}  effects: ${formatEffects(spec.effects)}`,
    ),
  )

  const inputSchema = isPlainObject(spec.inputSchema) ? spec.inputSchema : null
  const props = inputSchema && isPlainObject(inputSchema.properties) ? inputSchema.properties : null
  const required = new Set<string>(
    inputSchema && Array.isArray(inputSchema.required)
      ? inputSchema.required.map(String)
      : [],
  )
  if (props && Object.keys(props).length > 0) {
    lines.push('')
    lines.push(p.bold('FLAGS'))
    const rows = Object.entries(props).map(([name, raw]) => {
      const prop = isPlainObject(raw) ? raw : {}
      const typeStr = Array.isArray(prop.enum)
        ? prop.enum.map(String).join('|')
        : String(prop.type ?? 'string')
      const reqStr = required.has(name) ? p.yellow('required') : 'optional'
      return [p.cyan(`--${name}`), typeStr, reqStr, String(prop.description ?? '')]
    })
    lines.push(...renderTable(['FLAG', 'TYPE', 'REQ', 'DESCRIPTION'], rows, p, { maxColWidth: 52, indent: '  ' }))
  }

  if (Array.isArray(spec.examples) && spec.examples.length > 0) {
    lines.push('')
    lines.push(p.bold('EXAMPLES'))
    for (const ex of spec.examples) {
      lines.push(`  ${p.dim('$')} ${String(ex)}`)
    }
  }
  return lines
}

function renderDoctor(data: Record<string, unknown>, p: Palette): string[] {
  const healthy = Boolean(data.healthy)
  const badge = healthy ? p.green('✓ HEALTHY') : p.yellow('! ISSUES FOUND')
  const lines: string[] = [
    `${p.bold('AISaaS Doctor')}  ${badge}`,
    p.dim(`CLI v${String(data.cli_version ?? '')} (api ${String(data.cli_api ?? '')}) · ${String(data.dir ?? '')}`),
    '',
  ]
  const checks = Array.isArray(data.checks) ? data.checks : []
  const rows = checks.filter(isPlainObject).map((c) => [
    c.ok ? p.green('✓') : p.red('✗'),
    String(c.name ?? ''),
    String(c.detail ?? ''),
  ])
  lines.push(...renderTable(['', 'CHECK', 'DETAIL'], rows, p, { maxColWidth: 72 }))
  return lines
}

function renderWhoami(data: Record<string, unknown>, p: Palette): string[] {
  const authBadge = data.authenticated ? p.green('✓ authenticated') : p.red('✗ not authenticated')
  const lines: string[] = [
    `${p.bold('AISaaS Identity')}  ${authBadge}`,
    `  Active Env:   ${p.cyan(String(data.active_env ?? '-'))}`,
    `  Console:      ${String(data.dashboard_url ?? '-')}`,
    `  Auth Source:  ${String(data.auth_source ?? '-')}`,
    `  Credentials:  ${String(data.credentials_file ?? '-')}`,
    `  Project:      ${data.project_bound ? String(data.worker_name ?? data.project_dir ?? 'bound') : p.dim('not bound')}`,
  ]
  if (isPlainObject(data.profiles)) {
    lines.push('')
    const rows = Object.entries(data.profiles)
      .filter(([, v]) => isPlainObject(v))
      .map(([envName, raw]) => {
        const prof = raw as Record<string, unknown>
        const marker = envName === data.active_env ? p.cyan(`* ${envName}`) : `  ${envName}`
        return [
          marker,
          prof.authenticated ? p.green('authenticated') : p.red('unauthenticated'),
          String(prof.dashboard_url ?? '-'),
        ]
      })
    lines.push(...renderTable(['ENV', 'STATUS', 'CONSOLE URL'], rows, p, { maxColWidth: 56 }))
  }
  return lines
}

function renderPlugins(data: Record<string, unknown>, p: Palette): string[] {
  const plugins = Array.isArray(data.plugins)
    ? data.plugins
    : [
        ...(Array.isArray(data.loaded) ? data.loaded : []),
        ...(Array.isArray(data.rejected) ? data.rejected : []),
      ]
  const loaded =
    data.loaded_count !== undefined
      ? Number(data.loaded_count)
      : Array.isArray(data.loaded)
        ? data.loaded.length
        : plugins.filter((pl) => isPlainObject(pl) && pl.status === 'loaded').length
  const rejected =
    data.rejected_count !== undefined
      ? Number(data.rejected_count)
      : Array.isArray(data.rejected)
        ? data.rejected.length
        : plugins.filter((pl) => isPlainObject(pl) && pl.status === 'rejected').length
  const total = data.total !== undefined ? Number(data.total) : plugins.length
  const badge = rejected === 0 ? p.green(`${loaded}/${total} loaded`) : p.red(`${loaded}/${total} loaded, ${rejected} rejected`)
  const apiSuffix = data.cli_api ? `  ${p.dim(`(cli_api ${String(data.cli_api)})`)}` : ''
  const lines: string[] = [
    `${p.bold('AISaaS Plugins')}  ${badge}${apiSuffix}`,
    '',
  ]
  const rows = plugins.filter(isPlainObject).map((pl) => [
    p.cyan(String(pl.plugin_id ?? '')),
    String(pl.service ?? ''),
    String(pl.version ?? ''),
    String(pl.command_count ?? 0),
    formatStatusCell(pl.status, p),
  ])
  lines.push(...renderTable(['PLUGIN', 'SERVICE', 'VERSION', 'CMDS', 'STATUS'], rows, p))
  return lines
}

function renderSdkPolicy(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] {
  const dryBadge = data.dry_run === true ? `  ${p.yellow('[DRY-RUN]')}` : ''
  const verdictBadge =
    verdict && verdict !== 'not_applicable' ? `  ${formatStatusCell(verdict.toUpperCase(), p)}` : ''
  const lines: string[] = [`${p.bold(commandId)}${verdictBadge}${dryBadge}`]

  const policyObj = isPlainObject(data.policy)
    ? data.policy
    : isPlainObject(data.proposed_policy)
      ? data.proposed_policy
      : null

  const metaPairs: Array<[string, unknown]> = [
    ['Project', data.project_id],
    ['Env', data.env],
    ['Source', data.source],
    ['Changed', typeof data.changed === 'boolean' ? (data.changed ? 'yes' : 'no') : undefined],
    ['History ID', data.history_id],
    ['Updated At', policyObj?.updated_at],
    ['Note', data.note],
  ]
  for (const [label, val] of metaPairs) {
    if (val !== undefined && val !== null && val !== '') {
      lines.push(`  ${p.dim(`${label}:`)} ${String(val)}`)
    }
  }

  if (isPlainObject(data.npm_latest) && Object.keys(data.npm_latest).length > 0) {
    const npmSummary = Object.entries(data.npm_latest)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join('  ')
    lines.push(`  ${p.dim('NPM Latest:')} ${npmSummary}`)
  }

  if (Array.isArray(data.package_lines)) {
    lines.push('')
    lines.push(p.bold(data.dry_run === true ? 'Proposed Package Lines' : 'SDK Package Lines'))
    const rows = data.package_lines.filter(isPlainObject).map((row) => [
      p.cyan(String(row.package ?? '')),
      String(row.latest ?? '-'),
      String(row.recommended ?? '-'),
      String(row.min_required ?? '-'),
      Array.isArray(row.blocked_versions) && row.blocked_versions.length > 0
        ? row.blocked_versions.map(String).join(', ')
        : '(none)',
    ])
    lines.push(
      ...renderTable(
        ['PACKAGE', 'LATEST', 'RECOMMENDED', 'MIN REQUIRED', 'BLOCKED'],
        rows,
        p,
        { maxColWidth: 44, indent: '  ' },
      ),
    )
  }

  if (policyObj && Array.isArray(policyObj.advisories) && policyObj.advisories.length > 0) {
    lines.push('')
    lines.push(`${p.bold('Advisories')} ${p.dim(`(${policyObj.advisories.length})`)}`)
    const advRows = policyObj.advisories.filter(isPlainObject).map((a) => [
      String(a.id ?? ''),
      formatStatusCell(a.severity, p),
      formatScalar(a.affected_packages),
      String(a.summary ?? ''),
    ])
    lines.push(
      ...renderTable(['ID', 'SEVERITY', 'PACKAGES', 'SUMMARY'], advRows, p, {
        maxColWidth: 48,
        indent: '  ',
      }),
    )
  }

  if (isPlainObject(data.summary) && Object.keys(data.summary).length > 0) {
    lines.push('')
    lines.push(p.bold('Fleet Summary'))
    lines.push(
      '  ' +
        Object.entries(data.summary)
          .map(([k, v]) => `${p.dim(`${k}=`)}${formatScalar(v)}`)
          .join('  '),
    )
  }

  if (Array.isArray(data.sites)) {
    lines.push('')
    lines.push(`${p.bold('Sites')} ${p.dim(`(${data.sites.length})`)}`)
    const siteItems = data.sites.filter(isPlainObject)
    if (
      siteItems.length > 0 &&
      siteItems.some(
        (s) =>
          'cli_version' in s ||
          'core_version' in s ||
          'kit_version' in s ||
          'compliance_status' in s,
      )
    ) {
      const siteRows = siteItems.map((s) => {
        const tsRaw = String(s.reported_at ?? s.updated_at ?? '-')
        const ts = tsRaw.length > 19 ? tsRaw.slice(0, 19).replace('T', ' ') : tsRaw
        return [
          p.cyan(String(s.project_id ?? s.id ?? '-')),
          formatStatusCell(s.status ?? s.compliance_status ?? '-', p),
          formatScalar(s.cli_version),
          formatScalar(s.core_version),
          formatScalar(s.kit_version),
          formatScalar(s.lock_sdk_version),
          formatScalar(s.source),
          ts,
        ]
      })
      lines.push(
        ...renderTable(
          ['PROJECT', 'STATUS', 'CLI', 'CORE', 'KIT', 'LOCK SDK', 'SOURCE', 'UPDATED'],
          siteRows,
          p,
          { maxColWidth: 32, indent: '  ' },
        ),
      )
    } else {
      lines.push(...renderObjectArrayTable(siteItems, p, '  '))
    }
  }

  if (Array.isArray(data.history) && data.history.length > 0) {
    lines.push('')
    lines.push(`${p.bold('Policy History')} ${p.dim(`(${data.history.length})`)}`)
    lines.push(...renderObjectArrayTable(data.history.filter(isPlainObject), p, '  '))
  }

  if (isPlainObject(data.reported_versions)) {
    const rv = data.reported_versions
    lines.push('')
    lines.push(p.bold('Reported Versions'))
    lines.push(
      `  cli=${formatScalar(rv.cli_version)}  core=${formatScalar(rv.core_version)}  kit=${formatScalar(rv.kit_version)}  lock_cli=${formatScalar(rv.lock_cli_version)}  lock_sdk=${formatScalar(rv.lock_sdk_version)}  source=${formatScalar(rv.source)}`,
    )
  }

  if (isPlainObject(data.compliance)) {
    const comp = data.compliance
    lines.push('')
    lines.push(
      `${p.bold('Compliance')}  ${formatStatusCell(comp.status ?? (comp.passed ? 'passed' : 'failed'), p)}`,
    )
    if (Array.isArray(comp.packages)) {
      const pkgRows = comp.packages.filter(isPlainObject).map((pkg) => [
        p.cyan(String(pkg.package ?? '')),
        formatScalar(pkg.declared),
        formatScalar(pkg.installed),
        formatScalar(pkg.recommended),
        formatScalar(pkg.min_required),
        formatStatusCell(pkg.status, p),
      ])
      lines.push(
        ...renderTable(
          ['PACKAGE', 'DECLARED', 'INSTALLED', 'RECOMMENDED', 'MIN REQUIRED', 'STATUS'],
          pkgRows,
          p,
          { maxColWidth: 36, indent: '  ' },
        ),
      )
    }
    if (Array.isArray(comp.violations)) {
      for (const v of comp.violations) {
        lines.push(`  ${p.red('✗')} ${String(v)}`)
      }
    }
  }

  return lines
}

function renderQaReport(commandId: string, verdict: string, data: Record<string, unknown>, p: Palette): string[] {
  const verdictBadge = formatStatusCell(verdict.toUpperCase(), p)
  const lines: string[] = [`${p.bold(commandId)}  ${verdictBadge}`]

  const metaFields: Array<[string, unknown]> = [
    ['URL', data.url ?? (isPlainObject(data.browser_evidence) ? data.browser_evidence.url : undefined)],
    ['Dir', data.dir],
    ['Passed', data.passed !== undefined && data.required !== undefined ? `${data.passed}/${data.required}` : undefined],
    ['Failed', typeof data.failed === 'number' && data.failed > 0 ? data.failed : undefined],
  ]
  for (const [label, val] of metaFields) {
    if (val !== undefined && val !== null && val !== '') {
      lines.push(`  ${label}: ${String(val)}`)
    }
  }

  if (Array.isArray(data.checks)) {
    lines.push('')
    const rows = data.checks.filter(isPlainObject).map((c) => [
      c.ok === true || c.passed === true || c.status === 'passed' ? p.green('✓') : p.red('✗'),
      String(c.id ?? c.name ?? c.rule ?? ''),
      String(c.detail ?? c.message ?? c.reason ?? (c.ok || c.passed ? 'ok' : 'failed')),
    ])
    lines.push(...renderTable(['', 'CHECK', 'DETAIL'], rows, p, { maxColWidth: 72 }))
  }

  if (Array.isArray(data.journeys)) {
    lines.push('')
    const rows = data.journeys.filter(isPlainObject).map((j) => [
      formatStatusCell(j.status, p),
      String(j.id ?? ''),
      String(j.detail ?? ''),
    ])
    lines.push(...renderTable(['STATUS', 'JOURNEY', 'DETAIL'], rows, p, { maxColWidth: 72 }))
  }

  if (isPlainObject(data.browser_evidence)) {
    const b = data.browser_evidence
    lines.push('')
    lines.push(p.bold('Browser Evidence'))
    lines.push(
      `  Verdict: ${formatStatusCell(b.verdict, p)}  CLS: ${String(b.cls_score ?? '-')}  Console Errors: ${Array.isArray(b.console_errors) ? b.console_errors.length : 0}  Page Errors: ${Array.isArray(b.page_errors) ? b.page_errors.length : 0}  Failed Requests: ${Array.isArray(b.failed_requests) ? b.failed_requests.length : 0}`,
    )
    lines.push(
      `  Overflow: desktop=${formatScalar(b.horizontal_overflow_desktop)} mobile=${formatScalar(b.horizontal_overflow_mobile)}`,
    )
    if (Array.isArray(b.failures) && b.failures.length > 0) {
      for (const f of b.failures) lines.push(`  ${p.red('✗')} ${String(f)}`)
    }
  }

  return lines
}

const PREFERRED_TABLE_COLUMNS = [
  'id',
  'app_id',
  'project_id',
  'agent_id',
  'ticket_id',
  'finding_id',
  'plugin_id',
  'quota_group_id',
  'experiment_id',
  'change_id',
  'run_id',
  'name',
  'title',
  'layer',
  'version',
  'kind',
  'service',
  'role',
  'domain',
  'site_type',
  'runner_id',
  'model_profile_id',
  'status',
  'verdict',
  'busy_state',
  'autonomy_level',
  'severity',
  'priority',
  'ok',
  'roles',
  'free_slots',
  'max_parallel',
  'active_count',
  'capacity',
  'daily_budget_usd',
  'triggers',
  'requires',
  'detail',
  'summary',
  'updated_at',
]

function selectTableColumns(items: Record<string, unknown>[]): string[] {
  const allKeys = new Set<string>()
  for (const item of items.slice(0, 20)) {
    for (const k of Object.keys(item)) {
      allKeys.add(k)
    }
  }
  if (allKeys.has('app_id') && allKeys.has('project_id')) {
    allKeys.delete('project_id')
  }
  const ordered: string[] = []
  for (const pref of PREFERRED_TABLE_COLUMNS) {
    if (allKeys.has(pref)) {
      ordered.push(pref)
      allKeys.delete(pref)
    }
  }
  for (const k of allKeys) {
    if (k === 'owner_user_id' || k === 'created_at' || k === 'last_probe_at' || k === 'journey') continue
    ordered.push(k)
  }
  return ordered.slice(0, 7)
}

function formatTableHeader(key: string): string {
  return key.replace(/_/g, ' ').toUpperCase()
}

function renderObjectArrayTable(items: Record<string, unknown>[], p: Palette, indent = ''): string[] {
  const cols = selectTableColumns(items)
  const headers = cols.map(formatTableHeader)
  const rows = items.map((item) =>
    cols.map((col) => {
      const val = item[col]
      if (col === 'status' || col === 'verdict' || col === 'busy_state' || col === 'ok') {
        return formatStatusCell(val, p)
      }
      if (col === 'updated_at' && typeof val === 'string' && val.length > 19) {
        return val.slice(0, 19).replace('T', ' ')
      }
      if (col === 'digest' && typeof val === 'string' && /^[a-f0-9]{32,}$/i.test(val)) {
        return val.slice(0, 12)
      }
      return formatScalar(val)
    }),
  )
  return renderTable(headers, rows, p, { maxColWidth: 44, indent })
}

function renderGenericValue(val: unknown, p: Palette, depth = 0): string[] {
  const indent = '  '.repeat(depth)
  if (val === null || val === undefined) {
    return [`${indent}${p.dim('(empty)')}`]
  }
  if (typeof val !== 'object') {
    return [`${indent}${String(val)}`]
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return [`${indent}${p.dim('(none)')}`]
    if (val.every(isPlainObject)) {
      return renderObjectArrayTable(val, p, indent)
    }
    return val.map((item) => `${indent}- ${formatScalar(item)}`)
  }

  const obj = val as Record<string, unknown>
  const entries = Object.entries(obj)
  if (entries.length === 0) return [`${indent}${p.dim('(empty)')}`]

  const scalarEntries: Array<[string, unknown]> = []
  const complexEntries: Array<[string, unknown]> = []
  for (const [k, v] of entries) {
    if (
      v === null ||
      v === undefined ||
      typeof v !== 'object' ||
      (Array.isArray(v) && (v.length === 0 || v.every((x) => typeof x !== 'object' || x === null)))
    ) {
      scalarEntries.push([k, v])
    } else {
      complexEntries.push([k, v])
    }
  }

  const lines: string[] = []
  if (scalarEntries.length > 0) {
    const keyWidth = Math.min(
      26,
      scalarEntries.reduce((max, [k]) => Math.max(max, k.length), 0),
    )
    for (const [k, v] of scalarEntries) {
      const formatted =
        k === 'status' || k === 'verdict' || k === 'healthy' || k === 'ok'
          ? formatStatusCell(v, p)
          : formatScalar(v)
      lines.push(`${indent}${p.dim(padEndDisplay(`${k}:`, keyWidth + 1))} ${formatted}`)
    }
  }

  for (const [k, v] of complexEntries) {
    if (lines.length > 0) lines.push('')
    if (Array.isArray(v)) {
      lines.push(`${indent}${p.bold(k)} ${p.dim(`(${v.length})`)}`)
      if (v.every(isPlainObject)) {
        lines.push(...renderObjectArrayTable(v, p, indent))
      } else {
        for (const item of v) {
          lines.push(`${indent}  - ${formatScalar(item)}`)
        }
      }
    } else if (isPlainObject(v)) {
      lines.push(`${indent}${p.bold(k)}`)
      if (depth >= 2) {
        lines.push(`${indent}  ${formatScalar(v)}`)
      } else {
        lines.push(...renderGenericValue(v, p, depth + 1))
      }
    }
  }

  return lines
}

export function formatHuman(result: CommandResult, opts?: FormatHumanOptions): string {
  const prevMaxWidth = activeFormatMaxWidth
  activeFormatMaxWidth = opts?.maxWidth
  try {
    return formatHumanInner(result, opts)
  } finally {
    activeFormatMaxWidth = prevMaxWidth
  }
}

function formatHumanInner(result: CommandResult, opts?: FormatHumanOptions): string {
  const p = createPalette(shouldUseColor(opts?.color))
  const env = result.envelope

  if (!env.ok && env.error) {
    const lines = [
      `${p.red('✗')} ${p.bold(`ERROR [${env.error.code}]`)} ${p.dim(`(exit ${env.error.exit_code})`)}: ${env.error.reason}`,
    ]
    if (env.error.hint) {
      lines.push(`  ${p.yellow('Hint:')} ${env.error.hint}`)
    }
    if (isPlainObject(env.data) && (Array.isArray(env.data.checks) || Array.isArray(env.data.journeys) || isPlainObject(env.data.browser_evidence))) {
      lines.push('')
      lines.push(...renderQaReport(env.command_id, env.verdict ?? 'failed', env.data, p))
    }
    return lines.join('\n')
  }

  const data = env.data
  let lines: string[]

  if (isPlainObject(data)) {
    if (data.help === true && isPlainObject(data.command)) {
      lines = renderCommandSpec(data.command, p)
    } else if (env.command_id === 'cli.help' && isPlainObject(data.catalog)) {
      lines = renderCatalog(data.catalog, p, data)
    } else if (data.level === 'catalog' && Array.isArray(data.services)) {
      lines = renderCatalog(data, p)
    } else if (data.level === 'service' && Array.isArray(data.groups)) {
      lines = renderServiceSchema(data, p)
    } else if (data.level === 'resource' && Array.isArray(data.commands)) {
      lines = renderResourceSchema(data, p)
    } else if (data.level === 'command' && isPlainObject(data.command)) {
      lines = renderCommandSpec(data.command, p)
    } else if (data.level === 'all' && Array.isArray(data.commands)) {
      const cmds = data.commands.filter(isPlainObject)
      const rows = cmds.map((c) => [
        p.cyan(Array.isArray(c.path) ? c.path.join(' ') : String(c.id ?? '')),
        String(c.risk ?? ''),
        formatEffects(c.effects),
        String(c.summary ?? ''),
      ])
      lines = [
        p.bold(`AISaaS CLI All Commands (${cmds.length})`),
        '',
        ...renderTable(['COMMAND', 'RISK', 'EFFECTS', 'SUMMARY'], rows, p, { maxColWidth: 52 }),
      ]
    } else if (env.command_id === 'project.list' && Array.isArray(data.apps)) {
      const apps = data.apps.filter(isPlainObject)
      const rows = apps.map((a) => {
        const sdkParts: string[] = []
        if (a.sdk_core) sdkParts.push(`core=${String(a.sdk_core)}`)
        if (a.sdk_kit) sdkParts.push(`kit=${String(a.sdk_kit)}`)
        const sdkCell = sdkParts.length > 0 ? sdkParts.join(' ') : p.dim('-')
        const gitRaw = String(a.git_status ?? 'unlinked')
        const gitCell =
          gitRaw === 'clean'
            ? p.green('clean')
            : gitRaw.startsWith('dirty')
              ? p.yellow(gitRaw)
              : p.dim(gitRaw)
        const frozenCell = a.is_frozen
          ? p.yellow(
              a.freeze_until ? `frozen(${String(a.freeze_until).slice(0, 10)})` : 'frozen',
            )
          : p.dim('-')
        return [
          p.cyan(String(a.app_id ?? a.project_id ?? '-')),
          String(a.site_type ?? '-'),
          String(a.domain ?? '-'),
          frozenCell,
          sdkCell,
          gitCell,
          String(a.local_dir ?? '-'),
        ]
      })
      lines = [
        `${p.bold('AISaaS Projects')} ${p.dim(`(env=${String(data.env ?? '-')}  total=${String(data.count ?? apps.length)}  linked=${String(data.linked_local_count ?? 0)})`)}`,
        '',
        ...renderTable(['PROJECT', 'TYPE', 'DOMAIN', 'FROZEN', 'SDK', 'GIT', 'LOCAL DIR'], rows, p, {
          maxColWidth: 36,
        }),
      ]
    } else if (env.command_id === 'workspace.list' && Array.isArray(data.workspaces)) {
      const workspaces = data.workspaces.filter(isPlainObject)
      const rows = workspaces.map((w) => [
        w.active ? p.green('*') : p.dim('-'),
        p.cyan(String(w.workspace_id ?? '-')),
        String(w.slug ?? '-'),
        String(w.name ?? '-'),
        String(w.role ?? '-'),
        String(w.plan ?? '-'),
      ])
      lines = [
        `${p.bold('AISaaS Workspaces')} ${p.dim(`(active=${String(data.active_workspace ?? 'none')}  total=${String(data.count ?? workspaces.length)})`)}`,
        '',
        ...renderTable(['ACTIVE', 'WORKSPACE ID', 'SLUG', 'NAME', 'ROLE', 'PLAN'], rows, p, {
          maxColWidth: 36,
        }),
      ]
    } else if (env.command_id === 'workspace.members' && Array.isArray(data.members)) {
      const members = data.members.filter(isPlainObject)
      const rows = members.map((m) => [
        p.cyan(String(m.user_id ?? '-')),
        String(m.email ?? '-'),
        String(m.name ?? '-'),
        String(m.role ?? '-'),
        formatScalar(m.projects),
        formatScalar(m.envs),
      ])
      lines = [
        `${p.bold('Workspace Members')} ${p.dim(`(workspace=${String(data.workspace_id ?? '-')}  total=${String(data.count ?? members.length)})`)}`,
        '',
        ...renderTable(['USER ID', 'EMAIL', 'NAME', 'ROLE', 'PROJECTS', 'ENVS'], rows, p, {
          maxColWidth: 36,
        }),
      ]
    } else if (env.command_id === 'growth.seo.matrix' && Array.isArray(data.sites)) {
      const sites = data.sites.filter(isPlainObject)
      const totals = isPlainObject(data.totals) ? data.totals : {}
      const rows = sites.map((s) => {
        const gsc = isPlainObject(s.gsc) ? s.gsc : {}
        const idx = isPlainObject(s.indexing) ? s.indexing : {}
        const oseo = isPlainObject(s.openseo) ? s.openseo : {}
        const lp = isPlainObject(s.live_probe) ? s.live_probe : null
        const gaps = Array.isArray(s.gaps) ? s.gaps.map(String) : []

        const gIdxCell =
          idx.google_indexed !== null && idx.google_indexed !== undefined && idx.google_total !== null && idx.google_total !== undefined
            ? `${String(idx.google_indexed)}/${String(idx.google_total)}`
            : '-'
        const bIdxCell =
          idx.bing_indexed !== null && idx.bing_indexed !== undefined && idx.bing_total !== null && idx.bing_total !== undefined
            ? `${String(idx.bing_indexed)}/${String(idx.bing_total)}`
            : '-'
        const gscCell = `${String(gsc.impressions ?? 0)}/${String(gsc.clicks ?? 0)}/${String(gsc.pos_1_20_count ?? 0)}`
        const oseoCell = `${String(oseo.tracked_keywords ?? 0)}kw/${String(oseo.ai_citations ?? 0)}cit`

        const boolCell = (val: unknown): string =>
          val === true ? p.green('Y') : val === false ? p.red('N') : p.dim('-')
        const botCell = lp
          ? lp.ai_crawler_policy === 'explicit_allow' || lp.ai_crawler_policy === 'allow_all'
            ? p.green(String(lp.ai_crawler_policy))
            : lp.ai_crawler_policy === 'missing'
              ? p.yellow('missing')
              : p.red(String(lp.ai_crawler_policy))
          : p.dim('-')

        return [
          p.cyan(String(s.project_id ?? '-')),
          String(s.domain ?? '-'),
          gscCell,
          gIdxCell,
          bIdxCell,
          String(idx.unindexed_count ?? 0),
          oseoCell,
          lp ? boolCell(lp.max_image_preview_large) : p.dim('-'),
          lp ? boolCell(lp.og_image_present) : p.dim('-'),
          lp ? String(lp.image_sitemap_count ?? 0) : p.dim('-'),
          lp ? String(lp.hreflang_count ?? 0) : p.dim('-'),
          botCell,
          lp ? boolCell(lp.llms_txt_ok) : p.dim('-'),
          gaps.length > 0 ? p.yellow(gaps.join(', ')) : p.green('ok'),
        ]
      })
      lines = [
        `${p.bold('AISaaS SEO/GEO Matrix')} ${p.dim(`(env=${String(data.env ?? '-')}  days=${String(data.days ?? 28)}  sites=${String(data.project_count ?? sites.length)}  live_probe=${String(data.live_probe ?? true)})`)}`,
        `${p.dim(`Totals: GSC ${String(totals.gsc_impressions ?? 0)} imp / ${String(totals.gsc_clicks ?? 0)} clk / ${String(totals.pos_1_20_queries_total ?? 0)} Pos1-20 | Unindexed ${String(totals.unindexed_total ?? 0)} | OpenSEO ${String(totals.openseo_tracked_keywords ?? 0)} kw / ${String(totals.openseo_ai_citations ?? 0)} AI cit`)}`,
        '',
        ...renderTable(
          [
            'PROJECT',
            'DOMAIN',
            'GSC(I/C/P20)',
            'G-IDX',
            'B-IDX',
            'UNIDX',
            'OSEO',
            'IMG-LG',
            'OG',
            'IMG-SM',
            'HREF',
            'AI-BOT',
            'LLMS',
            'GAPS',
          ],
          rows,
          p,
          { maxColWidth: 28 },
        ),
      ]
    } else if (env.command_id === 'growth.keyword.expand' && isPlainObject(data.clusters)) {
      const clusters = data.clusters
      const newPages = Array.isArray(clusters.new_page) ? clusters.new_page.filter(isPlainObject) : []
      const expandExisting = Array.isArray(clusters.expand_existing)
        ? clusters.expand_existing.filter(isPlainObject)
        : []
      const alreadyCovered = Array.isArray(clusters.already_covered) ? clusters.already_covered : []
      const seeds = Array.isArray(data.seeds_used) ? data.seeds_used.map(String) : []
      const vol = isPlainObject(data.volume_check) ? data.volume_check : null
      const trk = isPlainObject(data.track_result) ? data.track_result : null
      const dsp = isPlainObject(data.dispatch_result) ? data.dispatch_result : null

      const outLines: string[] = [
        `${p.bold('AISaaS Keyword Expand')} ${p.dim(`(project=${String(data.project_id ?? '-')}  domain=${String(data.domain ?? '-')}  lang=${String(data.lang ?? 'en')}  sitemap=${String(data.existing_sitemap_count ?? 0)}  candidates=${String(data.candidates_total ?? 0)}${data.dry_run ? '  dry-run' : ''})`)}`,
        `${p.dim(`Seeds (${seeds.length}): ${seeds.length > 0 ? seeds.join(', ') : '(none)'}`)}`,
      ]

      outLines.push('', p.bold(`New Page Opportunities (${newPages.length})`))
      if (newPages.length > 0) {
        const npRows = newPages.slice(0, 15).map((c) => {
          const score = Number(c.opportunity_score ?? 0)
          const scoreCell = score >= 75 ? p.green(String(score)) : score >= 55 ? p.cyan(String(score)) : p.dim(String(score))
          const volCell =
            c.search_volume !== undefined || c.keyword_difficulty !== undefined
              ? `${String(c.search_volume ?? '-')}/${String(c.keyword_difficulty ?? '-')}`
              : p.dim('-')
          const flagCell = c.trademark_caution ? p.yellow('TM!') : p.green('ok')
          return [
            scoreCell,
            String(c.intent ?? '-'),
            p.cyan(String(c.suggested_slug ?? '-')),
            String(c.primary_keyword ?? '-'),
            String(c.variant_count ?? 1),
            volCell,
            flagCell,
          ]
        })
        outLines.push(
          ...renderTable(
            ['SCORE', 'INTENT', 'SUGGESTED SLUG', 'PRIMARY KEYWORD', 'VARS', 'VOL/KD', 'FLAG'],
            npRows,
            p,
            { maxColWidth: 34 },
          ),
        )
      } else {
        outLines.push(p.dim('  (no uncovered new-page clusters found)'))
      }

      outLines.push('', p.bold(`Expand Existing (${expandExisting.length})`))
      if (expandExisting.length > 0) {
        const exRows = expandExisting.slice(0, 15).map((c) => {
          const score = Number(c.opportunity_score ?? 0)
          const scoreCell = score >= 75 ? p.green(String(score)) : p.cyan(String(score))
          const kws = Array.isArray(c.keywords) ? c.keywords.slice(0, 3).map(String).join(', ') : '-'
          return [
            scoreCell,
            p.cyan(String(c.existing_url ?? '-')),
            kws,
            String(c.recommended_action ?? '-'),
          ]
        })
        outLines.push(
          ...renderTable(
            ['SCORE', 'EXISTING URL', 'NEW LONG-TAIL KEYWORDS', 'RECOMMENDED ACTION'],
            exRows,
            p,
            { maxColWidth: 42 },
          ),
        )
      } else {
        outLines.push(p.dim('  (no existing-page expansion opportunities found)'))
      }

      const footerParts: string[] = [`already_covered=${alreadyCovered.length}`]
      if (vol?.enabled) {
        footerParts.push(
          `volume=${String(vol.status ?? '-')} (${String(vol.checked_count ?? 0)}/${String(vol.candidates_planned ?? 0)}, est=$${String(vol.estimated_cost_usd ?? 0)} / cap=$${String(vol.budget_cap_usd ?? 0)})`,
        )
      }
      if (trk?.enabled) {
        footerParts.push(
          `track=${String(trk.status ?? '-')} (added=${String(trk.added_count ?? 0)}, planned=${Array.isArray(trk.planned_keywords) ? trk.planned_keywords.length : 0})`,
        )
      }
      if (dsp?.enabled) {
        footerParts.push(
          `dispatch=${String(dsp.status ?? '-')} (created=${String(dsp.created_count ?? 0)}, planned=${Array.isArray(dsp.planned_tickets) ? dsp.planned_tickets.length : 0}, dup_skip=${String(dsp.skipped_duplicate_count ?? 0)})`,
        )
      }
      outLines.push('', p.dim(footerParts.join(' | ')))
      lines = outLines
    } else if (env.command_id === 'base.doctor') {
      lines = renderDoctor(data, p)
    } else if (env.command_id === 'base.whoami') {
      lines = renderWhoami(data, p)
    } else if (env.command_id === 'plugin.list') {
      lines = renderPlugins(data, p)
    } else if (env.command_id.startsWith('console.policy.')) {
      lines = renderSdkPolicy(env.command_id, env.verdict ?? 'not_applicable', data, p)
    } else if (
      env.command_id.startsWith('qa.') &&
      (Array.isArray(data.checks) || Array.isArray(data.journeys) || isPlainObject(data.browser_evidence))
    ) {
      lines = renderQaReport(env.command_id, env.verdict ?? 'not_applicable', data, p)
    } else {
      lines = []
      if (env.verdict && env.verdict !== 'not_applicable') {
        lines.push(`${p.bold(env.command_id)}  ${formatStatusCell(env.verdict.toUpperCase(), p)}`)
        lines.push('')
      }
      lines.push(...renderGenericValue(data, p, 0))
    }
  } else {
    lines = renderGenericValue(data, p, 0)
  }

  if (env.notices.length > 0) {
    lines.push('')
    for (const notice of env.notices) {
      lines.push(`${p.yellow('Notice:')} ${notice}`)
    }
  }

  return lines.join('\n')
}
