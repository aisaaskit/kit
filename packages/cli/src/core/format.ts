import type { CommandResult } from './envelope.js'
import {
  renderConsoleAiModelsCommand,
  renderDiscoverCommand,
  renderGameCommand,
  renderMlCommand,
  renderOpsClusterCommand,
  renderOpsLockCommand,
  renderOpsLoops,
  renderOpsPatrolCommand,
  renderProjectRuntime,
} from './format-domains.js'
import {
  createPalette,
  displayWidth,
  formatStatusCell,
  getActiveFormatMaxWidth,
  isPlainObject,
  padEndDisplay,
  renderTable,
  resolveTerminalMaxWidth,
  setActiveFormatMaxWidth,
  shouldUseColor,
  stripAnsi,
  truncateText,
  wrapTextDisplay,
  type Palette,
} from './format-primitives.js'
import { OFFICIAL_CLI_PLUGINS } from './plugins.js'

export interface FormatHumanOptions {
  color?: boolean
  maxWidth?: number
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

function formatEffects(effects: unknown): string {
  if (!isPlainObject(effects)) return '-'
  const parts: string[] = []
  if (effects.local && effects.local !== 'none') parts.push(`local:${effects.local}`)
  if (effects.remote && effects.remote !== 'none') parts.push(`remote:${effects.remote}`)
  return parts.length > 0 ? parts.join(', ') : 'read-only'
}

const FIRST_CLASS_DOMAINS = [
  'discover',
  'project',
  'growth',
  'game',
  'ml',
  'console',
  'ops',
] as const

const CLI_TOOL_DOMAINS = ['skill', 'plugin'] as const

const ESSENTIALS_LIST =
  'next, login, logout, whoami, doctor, update, config, version, schema'

const COMPACT_DOMAIN_SUMMARIES: Record<string, string> = {
  discover: 'Market discovery & LLM Wiki: brief, SERP, spy & wiki',
  project: 'Lifecycle, db, env, graph, assets, deploy & qa gates',
  growth: 'Audit, 8D diagnose, funnel, economics, SEO, promo & mail',
  game: 'HTML5 & CN mini-game release, ads, policy & pack',
  ml: 'Vertical 3-5B dataset, training, eval & routing',
  console: 'Control Plane, profiles, workspaces, Vault, policy & ai',
  ops: 'Cloud ops (tickets, cluster, cron, locks, meta) & patrol',
}

const WIDE_DOMAIN_SUMMARIES: Record<string, string> = {
  discover: 'Pre-build market discovery & LLM Wiki: brief, SERP, pain mining, spy & wiki',
  project: 'Project lifecycle, db, env, graph, assets, deploy & QA quality gates',
  growth: 'Portfolio audit, 8D diagnose, funnels, economics, SEO/GEO, outreach, promo & mail',
  game: 'HTML5 & CN mini-game release, ad audits, channel policies & packaging',
  ml: 'Vertical 3-5B dataset curation, rule parity, training, eval & routing',
  console: 'Control Plane lifecycle, profiles, workspaces, Vault creds, policy & AI routing/eval',
  ops: 'Cloud ops (tickets, cluster, cron, locks, loops, inbox, memory, meta) & local patrol',
  skill: 'Multi-agent skill listing, install, resolution, knowhow, sync & publish',
  plugin: 'Official CLI plugin inspection & installation (ops patrol & custom plugins)',
}

const FRIENDLY_SERVICE_SUMMARIES: Record<string, string> = {
  ...WIDE_DOMAIN_SUMMARIES,
  ...Object.fromEntries(OFFICIAL_CLI_PLUGINS.map((plugin) => [plugin.service, plugin.summary])),
}

const PROJECT_SUB_RESOURCES: ReadonlyArray<{ key: string; summary: string }> = [
  { key: 'db', summary: 'Database schema, SQL generation, backups, queries & migrations' },
  { key: 'env', summary: 'Environment bindings, isolation checks, provisioning & secrets' },
  { key: 'graph', summary: 'AppGraph compilation, query, diff & push' },
  { key: 'assets', summary: 'Visual & media asset optimization' },
  { key: 'deploy', summary: 'Plan, build-proof, gated push, ship, status, verify & rollback' },
  { key: 'qa', summary: 'Quality gates: smoke, walkthrough, billing, MCP, pricing-parity & SEO' },
]

const CONSOLE_SUB_RESOURCES: ReadonlyArray<{ key: string; summary: string }> = [
  { key: 'profile', summary: 'Console connection profiles (list, show, add, use, remove)' },
  { key: 'workspace', summary: 'Workspaces: list, use, create, members, invite & billing' },
  { key: 'policy', summary: 'SDK & CLI dual-line version policy (show, set, sync)' },
  { key: 'cred', summary: 'Console Encrypted Vault credentials (list, set, delete, check, exec)' },
  { key: 'collector', summary: 'External telemetry collectors (list, set, delete)' },
  { key: 'ai', summary: 'AI gateways, capabilities, per-project model routing, evals & sandbox' },
]

const OPS_SUB_RESOURCES: ReadonlyArray<{
  key: string
  summary: string
  optionalPlugin?: string
}> = [
  { key: 'ticket', summary: 'Operations work orders (list, create, show, claim, handoff, close)' },
  { key: 'cluster', summary: 'Cloud Console runner cluster, dispatch, category routing & breakers' },
  { key: 'cron', summary: 'Scheduled cron jobs (list, pause, resume, run)' },
  { key: 'memory', summary: 'Durable operational memory (search, add, deprecate)' },
  { key: 'inbox', summary: 'Inbound email triage' },
  { key: 'lock', summary: 'Active claim leases & locks' },
  { key: 'meta', summary: 'Platform self-evolution (M0-M4): friction triage & release gates' },
  {
    key: 'patrol',
    summary: 'Local patrol runner daemon, agent pool, LoopLogs, evals & evolution',
    optionalPlugin: '@aisaaskit/plugin-patrol',
  },
]

const DISCOVER_GROWTH_SUB_RESOURCES: ReadonlyArray<{
  parent: 'discover' | 'growth'
  key: string
  summary: string
}> = [
  {
    parent: 'discover',
    key: 'wiki',
    summary: 'Karpathy LLM Wiki knowledge base, radar sources, topics & evals',
  },
  {
    parent: 'growth',
    key: 'mail',
    summary: 'Zero-secret Gmail operations backed by Console Encrypted Vault',
  },
]

const GAME_ML_SUB_RESOURCES: ReadonlyArray<{
  parent: 'game' | 'ml'
  key: string
  summary: string
}> = [
  {
    parent: 'game',
    key: 'policy',
    summary: 'Channel policy pack sync & preflight compliance audit',
  },
  {
    parent: 'game',
    key: 'ads',
    summary: 'Ad placement, CLS, and kids-page ad hygiene audit',
  },
  {
    parent: 'ml',
    key: 'provider',
    summary: 'Training & inference provider credentials & live status',
  },
  {
    parent: 'ml',
    key: 'dataset',
    summary: 'Production trace export, synthesis, curation & PII audit',
  },
  {
    parent: 'ml',
    key: 'model',
    summary: 'Rule-spec sync, fine-tuning, eval, quantization & 4-tier routing',
  },
]

const RESOURCE_GROUP_SUMMARIES: Record<string, string> = {
  'discover.wiki': 'Karpathy LLM Wiki knowledge base, radar sources, topics & evals',
  'discover.wiki.eval': 'Wiki Train/Holdout evaluation harness',
  'discover.wiki.source': 'Multi-source opportunity radar feeds',
  'discover.wiki.topic': 'Opportunity topic lifecycle',
  'project.assets': 'Visual & media asset optimization',
  'project.db': 'Database schema, SQL generation, backups, queries & migrations',
  'project.deploy': 'Deployment plan, build-proof, gated push, ship, verify & rollback',
  'project.env': 'Environment bindings, isolation checks, provisioning & secrets',
  'project.graph': 'AppGraph compilation & impact analysis',
  'project.qa': 'Quality gates: smoke, walkthrough, billing, MCP, pricing-parity & SEO',
  'growth.change': 'Change audit log',
  'growth.distribution': 'Distribution channel & PR tracking',
  'growth.email': 'Lifecycle email campaigns & subscribers',
  'growth.experiment': '14-day growth experiments',
  'growth.geo': 'GEO visibility sweeps & autonomous evolution',
  'growth.mail': 'Zero-secret Gmail operations backed by Console Encrypted Vault',
  'growth.openseo': 'OpenSEO rank & AI visibility tracking',
  'growth.outreach': 'GEO citation outreach pipeline',
  'growth.promote': 'Directory & MCP registry promotion',
  'growth.sync': 'Analytics & telemetry sync',
  'game.ads': 'Game ad hygiene & RPM audit',
  'game.policy': 'Channel policy check & sync',
  'ml.dataset': 'Dataset export, synthesis, curation & audit',
  'ml.model': 'Model spec sync, training, eval, quantization, deploy & routing',
  'ml.provider': 'GPU / ML provider status',
  'console.ai': 'AI gateways, capabilities, model routing, evals & sandbox',
  'console.ai.capabilities': 'AI capability registry',
  'console.ai.eval': 'Agent evaluation harness',
  'console.ai.gateways': 'AI gateway registry',
  'console.ai.models': 'AI model catalog & pricing CRUD',
  'console.ai.routing': 'Per-project dynamic model routing',
  'console.ai.sandbox': 'Sandbox verification & costs',
  'console.collector': 'External telemetry collectors',
  'console.cred': 'Console Encrypted Vault credentials',
  'console.policy': 'SDK & CLI dual-line version policy',
  'console.profile': 'Console connection profiles',
  'console.workspace': 'Workspaces: list, use, create, members, invite & billing',
  'ops.cluster': 'Agent cluster, dispatch, routing & circuit breakers',
  'ops.cluster.breaker': 'Agent cluster circuit breakers',
  'ops.cluster.category': 'Agent cluster category routing',
  'ops.cron': 'Scheduled cron jobs',
  'ops.inbox': 'Inbound email triage',
  'ops.lock': 'Active claim leases & locks',
  'ops.memory': 'Durable operational memory',
  'ops.meta': 'Platform self-evolution (M0-M4): friction triage & release gates',
  'ops.patrol': 'Autonomous patrol daemon, loops, worker pool, evals & evolution',
  'ops.patrol.agent': 'Agent worker pool & locks',
  'ops.patrol.eval': 'Patrol evaluation harness',
  'ops.patrol.evolve': 'Autonomous evolution proposals & replay',
  'ops.ticket': 'Operations work orders (tickets)',
  'skill.knowhow': 'Level 3 skill know-how references',
}

function resolveFriendlySummary(
  serviceName: string,
  rawSummary: string,
  useWide = false,
): string {
  if (!useWide && COMPACT_DOMAIN_SUMMARIES[serviceName]) {
    return COMPACT_DOMAIN_SUMMARIES[serviceName]
  }
  if (useWide && WIDE_DOMAIN_SUMMARIES[serviceName]) {
    return WIDE_DOMAIN_SUMMARIES[serviceName]
  }
  if (rawSummary.startsWith('Plugin service "') && FRIENDLY_SERVICE_SUMMARIES[serviceName]) {
    return FRIENDLY_SERVICE_SUMMARIES[serviceName]
  }
  return rawSummary
}

function readGroupCounts(serviceEntry: Record<string, unknown> | undefined): Record<string, number> {
  if (!serviceEntry || !isPlainObject(serviceEntry.group_counts)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(serviceEntry.group_counts)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    }
  }
  return out
}

function renderCatalog(
  catalog: Record<string, unknown>,
  p: Palette,
  header?: { cli_version?: unknown; cli_api?: unknown; usage?: unknown; all?: unknown },
): string[] {
  const showAll = header ? Boolean(header.all) : true
  const termWidth = resolveTerminalMaxWidth()
  const isWide = typeof termWidth === 'number' && termWidth > 115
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

  const buildDomainRow = (domain: string, wideSummary: boolean) => {
    const loaded = byName.get(domain)
    const cmdsText = loaded ? String(loaded.command_count ?? 0) : '0'
    return {
      domain,
      cmds: cmdsText,
      dimCmds: false,
      summary: resolveFriendlySummary(
        domain,
        loaded ? String(loaded.summary ?? '') : '',
        wideSummary,
      ),
    }
  }

  if (!showAll) {
    const domainRows = FIRST_CLASS_DOMAINS.map((d) => buildDomainRow(d, isWide))
    const maxDomainWidth = Math.max(
      displayWidth('DOMAIN'),
      ...domainRows.map((r) => displayWidth(r.domain)),
    )
    const maxCmdsWidth = Math.max(
      displayWidth('CMDS'),
      ...domainRows.map((r) => displayWidth(r.cmds)),
    )
    const cliToolsLine = CLI_TOOL_DOMAINS.map((tool) => {
      const loaded = byName.get(tool)
      const count = loaded?.command_count
      return count !== undefined ? `${p.cyan(tool)} (${String(count)})` : p.cyan(tool)
    }).join(', ')

    lines.push('')
    lines.push(p.bold('QUICKSTART'))
    lines.push(
      `  Audit URL:  ${p.cyan('npx aisaaskit project qa seo --url https://your-app.com')}`,
    )
    lines.push(`  New app:    ${p.cyan('npm create aisaaskit@latest my-app')}`)
    lines.push(`  Adopt repo: ${p.cyan('npx aisaaskit project adopt')}`)
    lines.push(
      `  Next step:  ${p.cyan('aisaaskit next --json')} ${p.dim('(or: aisaaskit project guide)')}`,
    )

    lines.push('')
    lines.push(p.bold('DOMAINS'))
    lines.push(
      ...renderTable(
        ['DOMAIN', 'CMDS', 'SUMMARY'],
        domainRows.map((r) => [
          p.cyan(r.domain),
          r.dimCmds ? p.dim(r.cmds) : r.cmds,
          r.summary,
        ]),
        p,
        {
          maxColWidth: 72,
          indent: '  ',
          minWidths: [maxDomainWidth, maxCmdsWidth],
        },
      ),
    )

    lines.push('')
    lines.push(p.bold('ESSENTIALS & CLI TOOLS'))
    lines.push(`  ${p.cyan(ESSENTIALS_LIST)}`)
    lines.push(`  CLI tools: ${cliToolsLine} ${p.dim('| `<domain> --help` | `--json`')}`)
    lines.push(
      `More: ${p.cyan('`aisaaskit --help --all`')} ${p.dim('(expand sub-resources under all 7 domains)')}`,
    )
    return lines
  }

  // Full --all view: 7 first-class domains + sub-resources + CLI tools + optional verticals
  const pushWrappedIndented = (text: string, indent = '  ', style?: (s: string) => string) => {
    const maxW = termWidth ? Math.max(32, termWidth - displayWidth(indent)) : undefined
    const wrapped = maxW ? wrapTextDisplay(text, maxW) : [text]
    for (const seg of wrapped) {
      lines.push(`${indent}${style ? style(seg) : seg}`)
    }
  }

  lines.push('')
  lines.push(p.bold('QUICKSTART'))
  pushWrappedIndented('Audit Live Site: npx aisaaskit project qa seo --url https://your-app.com')
  pushWrappedIndented('Create New App:  npm create aisaaskit@latest my-app')
  pushWrappedIndented('Adopt Existing:  npx aisaaskit project adopt')
  pushWrappedIndented('Guided Lifecycle (S0-S5): aisaaskit next --json (or `aisaaskit project guide`)')
  pushWrappedIndented(
    '6-Stage Pipeline: discover -> project init -> project verify -> project deploy push -> project qa walkthrough -> growth diagnose',
  )
  pushWrappedIndented(
    'Platform Evolution (M0-M4): aisaaskit ops meta next -> aisaaskit ops meta gate',
  )

  lines.push('')
  lines.push(p.bold('ESSENTIALS'))
  lines.push(`  ${p.cyan(ESSENTIALS_LIST)}`)

  const coreDomainRows = FIRST_CLASS_DOMAINS.map((d) => buildDomainRow(d, true))
  const knownServices = new Set<string>([
    'base',
    'schema',
    ...FIRST_CLASS_DOMAINS,
    ...CLI_TOOL_DOMAINS,
  ])
  for (const s of services) {
    const name = String(s.service ?? '')
    if (!knownServices.has(name)) {
      coreDomainRows.push({
        domain: name,
        cmds: String(s.command_count ?? 0),
        dimCmds: false,
        summary: resolveFriendlySummary(name, String(s.summary ?? ''), true),
      })
    }
  }

  const projectCounts = readGroupCounts(byName.get('project'))
  const projectSubRows = PROJECT_SUB_RESOURCES.map((sub) => ({
    label: `project ${sub.key}`,
    cmds: projectCounts[sub.key] !== undefined ? String(projectCounts[sub.key]) : '-',
    dimCmds: projectCounts[sub.key] === undefined,
    summary: sub.summary,
  }))

  const consoleCounts = readGroupCounts(byName.get('console'))
  const consoleSubRows = CONSOLE_SUB_RESOURCES.map((sub) => ({
    label: `console ${sub.key}`,
    cmds: consoleCounts[sub.key] !== undefined ? String(consoleCounts[sub.key]) : '-',
    dimCmds: consoleCounts[sub.key] === undefined,
    summary: sub.summary,
  }))

  const opsCounts = readGroupCounts(byName.get('ops'))
  const opsSubRows = OPS_SUB_RESOURCES.map((sub) => {
    const count = opsCounts[sub.key]
    const isUninstalledPlugin = Boolean(sub.optionalPlugin) && count === undefined
    return {
      label: `ops ${sub.key}`,
      cmds: count !== undefined ? String(count) : isUninstalledPlugin ? 'plugin' : '-',
      dimCmds: isUninstalledPlugin || count === undefined,
      summary: isUninstalledPlugin
        ? `${sub.summary} (plugin: ${sub.optionalPlugin})`
        : sub.summary,
    }
  })

  const discoverCounts = readGroupCounts(byName.get('discover'))
  const growthCounts = readGroupCounts(byName.get('growth'))
  const discoverGrowthSubRows = DISCOVER_GROWTH_SUB_RESOURCES.map((sub) => {
    const counts = sub.parent === 'discover' ? discoverCounts : growthCounts
    const count = counts[sub.key]
    return {
      label: `${sub.parent} ${sub.key}`,
      cmds: count !== undefined ? String(count) : '-',
      dimCmds: count === undefined,
      summary: sub.summary,
    }
  })

  const gameCounts = readGroupCounts(byName.get('game'))
  const mlCounts = readGroupCounts(byName.get('ml'))
  const gameMlSubRows = GAME_ML_SUB_RESOURCES.map((sub) => {
    const counts = sub.parent === 'game' ? gameCounts : mlCounts
    const count = counts[sub.key]
    return {
      label: `${sub.parent} ${sub.key}`,
      cmds: count !== undefined ? String(count) : '-',
      dimCmds: count === undefined,
      summary: sub.summary,
    }
  })

  const cliToolRows = CLI_TOOL_DOMAINS.map((tool) => {
    const loaded = byName.get(tool)
    return {
      label: tool,
      cmds: loaded ? String(loaded.command_count ?? 0) : '-',
      dimCmds: !loaded,
      summary: resolveFriendlySummary(
        tool,
        loaded ? String(loaded.summary ?? '') : '',
        true,
      ),
    }
  })

  const allLeftWidths = [
    ...coreDomainRows.map((r) => displayWidth(r.domain)),
    ...projectSubRows.map((r) => displayWidth(r.label)),
    ...consoleSubRows.map((r) => displayWidth(r.label)),
    ...opsSubRows.map((r) => displayWidth(r.label)),
    ...discoverGrowthSubRows.map((r) => displayWidth(r.label)),
    ...gameMlSubRows.map((r) => displayWidth(r.label)),
    ...cliToolRows.map((r) => displayWidth(r.label)),
  ]
  const globalLeftWidth = Math.max(
    displayWidth('DOMAIN'),
    displayWidth('SUB-RESOURCE'),
    displayWidth('TOOL'),
    ...allLeftWidths,
  )
  const globalCmdsWidth = Math.max(
    displayWidth('CMDS'),
    ...coreDomainRows.map((r) => displayWidth(r.cmds)),
    ...projectSubRows.map((r) => displayWidth(r.cmds)),
    ...consoleSubRows.map((r) => displayWidth(r.cmds)),
    ...opsSubRows.map((r) => displayWidth(r.cmds)),
    ...discoverGrowthSubRows.map((r) => displayWidth(r.cmds)),
    ...gameMlSubRows.map((r) => displayWidth(r.cmds)),
    ...cliToolRows.map((r) => displayWidth(r.cmds)),
  )

  lines.push('')
  lines.push(p.bold('DOMAINS (7 FIRST-CLASS PILLARS)'))
  lines.push(
    ...renderTable(
      ['DOMAIN', 'CMDS', 'SUMMARY'],
      coreDomainRows.map((r) => [
        p.cyan(r.domain),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )

  lines.push('')
  lines.push(p.bold('PROJECT SUB-RESOURCES'))
  lines.push(
    ...renderTable(
      ['SUB-RESOURCE', 'CMDS', 'SUMMARY'],
      projectSubRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )
  pushWrappedIndented(
    'Direct commands: init, adopt, add, dev, build, verify, upgrade, list, inspect, link, register, freeze, logs, runtime, guide',
    '  ',
    p.dim,
  )

  lines.push('')
  lines.push(p.bold('CONSOLE SUB-RESOURCES'))
  lines.push(
    ...renderTable(
      ['SUB-RESOURCE', 'CMDS', 'SUMMARY'],
      consoleSubRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )
  pushWrappedIndented('Direct commands: init, deploy, status', '  ', p.dim)

  lines.push('')
  lines.push(p.bold('OPS SUB-RESOURCES'))
  lines.push(
    ...renderTable(
      ['SUB-RESOURCE', 'CMDS', 'SUMMARY'],
      opsSubRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )
  pushWrappedIndented('Direct commands: loops (Cloud Console fleet LoopLogs)', '  ', p.dim)

  lines.push('')
  lines.push(p.bold('DISCOVER & GROWTH SUB-RESOURCES'))
  lines.push(
    ...renderTable(
      ['SUB-RESOURCE', 'CMDS', 'SUMMARY'],
      discoverGrowthSubRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )

  lines.push('')
  lines.push(p.bold('GAME & ML SUB-RESOURCES'))
  lines.push(
    ...renderTable(
      ['SUB-RESOURCE', 'CMDS', 'SUMMARY'],
      gameMlSubRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )
  pushWrappedIndented(
    'Direct commands (game): add, build, pack, walkthrough, playtest, publish',
    '  ',
    p.dim,
  )

  lines.push('')
  lines.push(p.bold('CLI TOOLS'))
  lines.push(
    ...renderTable(
      ['TOOL', 'CMDS', 'SUMMARY'],
      cliToolRows.map((r) => [
        p.cyan(r.label),
        r.dimCmds ? p.dim(r.cmds) : r.cmds,
        r.summary,
      ]),
      p,
      { maxColWidth: 72, indent: '  ', minWidths: [globalLeftWidth, globalCmdsWidth] },
    ),
  )

  lines.push('')
  pushWrappedIndented(
    'Tip: Run `aisaaskit <domain> [resource] --help` or `aisaaskit schema <domain>`. Pass `--json` for machine output.',
    '',
    p.dim,
  )
  return lines
}

const SERVICE_PROGRESSIVE_FOLD_THRESHOLD = 12

function formatResourceGroupSummary(
  parentPrefix: string,
  groupName: string,
  commands: Array<Record<string, unknown>>,
): string {
  const prefix = `${parentPrefix} ${groupName} `
  const leafNames = commands.map((cmd) => {
    const fullPath = String(cmd.path ?? cmd.id ?? '')
    return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath
  })
  const leafPreview =
    leafNames.length <= 6
      ? leafNames.join(', ')
      : `${leafNames.slice(0, 5).join(', ')}, +${leafNames.length - 5} more`
  const key = `${parentPrefix.replace(/\s+/g, '.')}.${groupName}`
  const curated = RESOURCE_GROUP_SUMMARIES[key]
  return curated ? `${curated} (${leafPreview})` : `Subcommands: ${leafPreview}`
}

function renderUninstalledPluginHelp(data: Record<string, unknown>, p: Palette): string[] {
  const termWidth = resolveTerminalMaxWidth() ?? 80
  const domain = String(data.domain ?? '')
  const pkg = String(data.package_name ?? '')
  const summary = String(data.summary ?? '')
  const installCmd = String(data.install_command ?? '')
  const npmCmd = String(data.npm_install_command ?? '')
  const skillId = String(data.skill_id ?? '')
  const lines: string[] = [
    `${p.bold(`aisaaskit ${domain}`)} ${p.dim('(plugin · not installed)')}`,
  ]
  if (summary) {
    lines.push(...wrapTextDisplay(summary, termWidth))
  }
  lines.push('')
  lines.push(p.bold('STATUS'))
  lines.push(
    ...wrapTextDisplay(
      `Provided by ${pkg}, which is not installed in this environment.`,
      Math.max(40, termWidth - 2),
    ).map((l) => `  ${l}`),
  )
  lines.push('')
  lines.push(p.bold('INSTALL'))
  if (installCmd) lines.push(`  ${p.cyan(installCmd)}`)
  if (npmCmd) lines.push(`  ${p.dim(npmCmd)}`)
  if (skillId) {
    lines.push('')
    lines.push(`${p.bold('SKILL')}  ${skillId}`)
  }
  lines.push('')
  lines.push(
    ...wrapTextDisplay(
      'Tip: Install `npm install -g aisaaskit` for all 7 domains out of the box.',
      termWidth,
    ).map((l) => p.dim(l)),
  )
  return lines
}

function renderServiceSchema(data: Record<string, unknown>, p: Palette): string[] {
  const termWidth = resolveTerminalMaxWidth()
  const service = String(data.service ?? '')
  const expandAll = data.expand_all === true
  const lines: string[] = [
    `${p.bold(`aisaaskit ${service}`)} ${p.dim(`(${String(data.owner ?? 'builtin')})`)}`,
  ]
  if (data.summary) {
    const summaryStr = String(data.summary)
    lines.push(...(termWidth ? wrapTextDisplay(summaryStr, termWidth) : [summaryStr]))
  }

  const groups = Array.isArray(data.groups) ? data.groups.filter(isPlainObject) : []
  const directCommands: Array<Record<string, unknown>> = []
  const multiGroups: Array<{ group: string; commands: Array<Record<string, unknown>> }> = []
  let totalCommands = 0

  for (const g of groups) {
    const cmds = Array.isArray(g.commands) ? g.commands.filter(isPlainObject) : []
    if (cmds.length === 0) continue
    totalCommands += cmds.length
    const isSubResourceGroup =
      cmds.length >= 2 ||
      cmds.some((c) => String(c.path ?? '').trim().split(/\s+/).filter(Boolean).length >= 3)
    if (isSubResourceGroup) {
      multiGroups.push({ group: String(g.group ?? ''), commands: cmds })
    } else {
      directCommands.push(...cmds)
    }
  }

  const shouldFold =
    !expandAll && totalCommands > SERVICE_PROGRESSIVE_FOLD_THRESHOLD && multiGroups.length > 0

  if (shouldFold) {
    lines.push('')
    lines.push(p.bold('RESOURCE GROUPS'))
    const groupRows = multiGroups.map(({ group, commands }) => [
      p.cyan(`${service} ${group}`),
      String(commands.length),
      formatResourceGroupSummary(service, group, commands),
    ])
    lines.push(
      ...renderTable(['GROUP', 'CMDS', 'SUMMARY'], groupRows, p, {
        maxColWidth: 56,
        indent: '  ',
      }),
    )

    if (directCommands.length > 0) {
      lines.push('')
      lines.push(p.bold('DIRECT COMMANDS'))
      const directRows = directCommands.map((cmd) => [
        p.cyan(String(cmd.path ?? cmd.id ?? '')),
        String(cmd.summary ?? ''),
      ])
      lines.push(
        ...renderTable(['COMMAND', 'SUMMARY'], directRows, p, {
          maxColWidth: 56,
          indent: '  ',
        }),
      )
    }

    lines.push('')
    const tipText = `Tip: Run \`aisaaskit ${service} <group> --help\` to expand a group, or \`aisaaskit ${service} --help --all\` for all commands.`
    lines.push(...(termWidth ? wrapTextDisplay(tipText, termWidth) : [tipText]).map((l) => p.dim(l)))
    return lines
  }

  lines.push('')
  const rows: string[][] = []
  for (const g of groups) {
    const cmds = Array.isArray(g.commands) ? g.commands.filter(isPlainObject) : []
    for (const cmd of cmds) {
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
  const tipText = `Tip: Run \`aisaaskit ${service} <command> --help\` for flags and examples.`
  lines.push(...(termWidth ? wrapTextDisplay(tipText, termWidth) : [tipText]).map((l) => p.dim(l)))
  return lines
}

function renderResourceSchema(data: Record<string, unknown>, p: Palette): string[] {
  const resource = String(data.resource ?? data.service ?? '')
  const expandAll = data.expand_all === true
  const summaryKey = resource.replace(/\s+/g, '.')
  const lines: string[] = [p.bold(`aisaaskit ${resource}`)]
  if (RESOURCE_GROUP_SUMMARIES[summaryKey]) {
    lines.push(RESOURCE_GROUP_SUMMARIES[summaryKey])
  }
  const commands = Array.isArray(data.commands) ? data.commands.filter(isPlainObject) : []

  if (!expandAll && commands.length > SERVICE_PROGRESSIVE_FOLD_THRESHOLD) {
    const resourceTokens = resource.split(/\s+/).filter(Boolean)
    const subGroupMap = new Map<string, Array<Record<string, unknown>>>()
    for (const cmd of commands) {
      const pathTokens = String(cmd.path ?? cmd.id ?? '')
        .split(/\s+/)
        .filter(Boolean)
      const nextToken = pathTokens[resourceTokens.length] ?? pathTokens[pathTokens.length - 1] ?? ''
      const list = subGroupMap.get(nextToken) ?? []
      list.push(cmd)
      subGroupMap.set(nextToken, list)
    }

    const directCommands: Array<Record<string, unknown>> = []
    const multiGroups: Array<{ group: string; commands: Array<Record<string, unknown>> }> = []
    for (const [group, list] of Array.from(subGroupMap.entries()).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (list.length >= 2) {
        multiGroups.push({ group, commands: list })
      } else {
        directCommands.push(...list)
      }
    }

    if (multiGroups.length > 0) {
      if (directCommands.length > 0) {
        lines.push('')
        const directRows = directCommands.map((cmd) => [
          p.cyan(String(cmd.path ?? cmd.id ?? '')),
          String(cmd.risk ?? ''),
          formatEffects(cmd.effects),
          String(cmd.summary ?? ''),
        ])
        lines.push(
          ...renderTable(['COMMAND', 'RISK', 'EFFECTS', 'SUMMARY'], directRows, p, {
            maxColWidth: 56,
          }),
        )
      }

      lines.push('')
      lines.push(p.bold('RESOURCE GROUPS'))
      const groupRows = multiGroups.map(({ group, commands: groupCmds }) => [
        p.cyan(`${resource} ${group}`),
        String(groupCmds.length),
        formatResourceGroupSummary(resource, group, groupCmds),
      ])
      lines.push(
        ...renderTable(['GROUP', 'CMDS', 'SUMMARY'], groupRows, p, {
          maxColWidth: 56,
          indent: '  ',
        }),
      )
      lines.push('')
      lines.push(
        p.dim(
          `Tip: Run \`aisaaskit ${resource} <group> --help\` to expand a group, or \`aisaaskit ${resource} --help --all\` for all commands.`,
        ),
      )
      return lines
    }
  }

  lines.push('')
  const rows = commands.map((cmd) => [
    p.cyan(String(cmd.path ?? cmd.id ?? '')),
    String(cmd.risk ?? ''),
    formatEffects(cmd.effects),
    String(cmd.summary ?? ''),
  ])
  lines.push(...renderTable(['COMMAND', 'RISK', 'EFFECTS', 'SUMMARY'], rows, p, { maxColWidth: 56 }))
  lines.push('')
  lines.push(p.dim(`Tip: Run \`aisaaskit ${resource} <command> --help\` for flags and examples.`))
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

function renderLifecycleNext(data: Record<string, unknown>, p: Palette): string[] {
  const stageCode = String(data.stage_code ?? '')
  const stageTitle = String(data.stage_title ?? '')
  const mode = String(data.mode ?? 'solo_local')
  const modeBadge =
    mode === 'console_connected' ? p.green('console_connected') : p.cyan('solo_local')
  const lines: string[] = [
    `${p.bold(`AISaaS Next · ${stageCode} ${stageTitle}`)}  [${modeBadge}]`,
    p.dim(
      `Stage: ${String(data.stage ?? '')}  Dir: ${String(data.dir ?? '')}${data.project_id ? `  Project: ${String(data.project_id)}` : ''}`,
    ),
  ]

  const satisfied = Array.isArray(data.satisfied_gates)
    ? data.satisfied_gates.filter(isPlainObject)
    : []
  if (satisfied.length > 0) {
    lines.push('', p.bold('SATISFIED GATES'))
    for (const g of satisfied) {
      lines.push(`  ${p.green('✓')} ${String(g.label ?? g.id ?? '')}`)
    }
  }

  const missing = Array.isArray(data.missing_gates)
    ? data.missing_gates.filter(isPlainObject)
    : []
  if (missing.length > 0) {
    lines.push('', p.bold('MISSING / PENDING GATES'))
    for (const g of missing) {
      const icon = g.blocking === false ? p.yellow('!') : p.red('✗')
      lines.push(`  ${icon} ${String(g.label ?? g.id ?? '')}`)
    }
  }

  const options = Array.isArray(data.next_options)
    ? data.next_options.filter(isPlainObject)
    : []
  if (options.length > 0) {
    lines.push('', p.bold('RECOMMENDED NEXT STEPS'))
    options.forEach((opt, idx) => {
      lines.push(`  ${p.bold(`${idx + 1}.`)} ${String(opt.label ?? opt.id ?? '')} ${p.dim(`[skill: ${String(opt.skill ?? 'aisaaskit-project-lifecycle')}]`)}`)
      if (opt.when) {
        lines.push(`     ${p.dim(`When: ${String(opt.when)}`)}`)
      }
      if (opt.command) {
        lines.push(`     ${p.dim('$')} ${p.cyan(String(opt.command))}`)
      }
    })
  }

  lines.push(
    '',
    p.dim(
      `Entry Skill: ${String(data.entry_skill ?? 'aisaaskit-project-lifecycle')} · Pass \`--json\` for machine-readable output.`,
    ),
  )
  return lines
}

const SKILL_ROLE_SECTION_ORDER: ReadonlyArray<{ key: string; title: string; subtitle: string }> = [
  { key: 'entry', title: 'ENTRY', subtitle: 'Dual pipeline entry points: single project (S0-S5) & platform evolution (M0-M4)' },
  { key: 'project_pipeline', title: 'PROJECT PIPELINE', subtitle: 'Core S0-S5 build, QA & growth skills' },
  { key: 'specialist', title: 'SPECIALIST', subtitle: 'Vertical & deep research extensions' },
  { key: 'platform_ops', title: 'PLATFORM OPS', subtitle: 'Fleet, intake triage & closed-loop executors' },
]

function renderSkillList(data: Record<string, unknown>, p: Palette): string[] {
  const skills = Array.isArray(data.skills) ? data.skills.filter(isPlainObject) : []
  const lines: string[] = [
    `${p.bold('AISaaS Skills')} ${p.dim(`(total=${String(data.count ?? skills.length)})`)}`,
  ]
  if (data.skills_root) {
    lines.push(p.dim(`Root: ${String(data.skills_root)}`))
  }

  const grouped = new Map<string, Array<Record<string, unknown>>>()
  for (const s of skills) {
    const group = String(s.role_group ?? 'specialist')
    const arr = grouped.get(group) ?? []
    arr.push(s)
    grouped.set(group, arr)
  }

  for (const sec of SKILL_ROLE_SECTION_ORDER) {
    const items = grouped.get(sec.key)
    if (!items || items.length === 0) continue
    lines.push('', `${p.bold(sec.title)} ${p.dim(`(${items.length}) — ${sec.subtitle}`)}`)
    const rows = items.map((s) => [
      p.cyan(String(s.id ?? '-')),
      String(s.layer ?? '-'),
      String(s.stage ?? '-'),
      formatScalar(s.triggers),
      formatScalar(s.requires),
    ])
    lines.push(
      ...renderTable(['SKILL', 'LAYER', 'STAGE', 'TRIGGERS', 'REQUIRES'], rows, p, {
        maxColWidth: 44,
        indent: '  ',
      }),
    )
  }

  lines.push(
    '',
    p.dim(
      'Tip: Filter by role (`--role entry|project_pipeline|specialist|platform_ops`) or layer (`--layer L0|L1|L2`).',
    ),
  )
  return lines
}

function renderMetaNext(data: Record<string, unknown>, p: Palette): string[] {
  const mode = String(data.mode ?? 'local_offline')
  const modeBadge =
    mode === 'console_connected'
      ? p.green('console_connected')
      : mode === 'console_degraded'
        ? p.yellow('console_degraded')
        : mode === 'console_unreachable'
          ? p.red('console_unreachable')
          : p.cyan('local_offline')
  const envStr = String(data.env ?? 'production')
  const lines: string[] = [
    `${p.bold('AISaaS Meta Next · M0 Friction Triage')}  [${modeBadge}]`,
    p.dim(`Env: ${envStr}  Entry Skill: ${String(data.entry_skill ?? 'aisaaskit-platform-evolve')}`),
  ]

  const signals = isPlainObject(data.signals) ? data.signals : {}
  const breakers = isPlainObject(signals.breakers) ? signals.breakers : {}
  const crons = isPlainObject(signals.crons) ? signals.crons : {}
  const tickets = isPlainObject(signals.tickets) ? signals.tickets : {}
  const locks = isPlainObject(signals.locks) ? signals.locks : {}
  const local = isPlainObject(signals.local) ? signals.local : {}

  const lockActive = Number(locks.active ?? 0)
  const lockExpCount = Number(locks.experiment_window_count ?? 0)
  const lockOpCount = Number(locks.operational_count ?? lockActive)
  const lockSummary =
    lockExpCount > 0
      ? `${String(lockActive)} (${String(lockOpCount)} op, ${String(lockExpCount)} exp)`
      : String(lockActive)

  lines.push(
    '',
    p.bold('SIGNAL SNAPSHOT'),
    `  Remote: breakers=${String(breakers.tripped ?? 0)}/${String(breakers.total ?? 0)} tripped · crons=${String(crons.failed ?? 0)} failed/${String(crons.stale ?? 0)} stale · in_review=${String(tickets.in_review_count ?? 0)} · locks=${lockSummary}`,
    `  Local:  skills=${String(local.skills_total ?? 0)} (${String(local.skills_invalid ?? 0)} invalid) · edge_violations=${String(local.edge_compat_violations ?? 0)} · version_mismatches=${String(local.version_mismatches ?? 0)}`,
  )

  const remoteErrors = Array.isArray(signals.remote_errors) ? signals.remote_errors.map(String) : []
  if (remoteErrors.length > 0) {
    lines.push(`  ${p.yellow('Remote degraded:')} ${remoteErrors.join('; ')}`)
  }

  const proposals = Array.isArray(data.proposals) ? data.proposals.filter(isPlainObject) : []
  if (proposals.length > 0) {
    lines.push('', p.bold('TOP PLATFORM EVOLUTION PROPOSALS'))
    proposals.forEach((prop, idx) => {
      const prio = String(prop.priority ?? 'P2')
      const prioStyled = prio === 'P0' ? p.red(prio) : prio === 'P1' ? p.yellow(prio) : p.cyan(prio)
      lines.push(
        `  ${p.bold(`${idx + 1}.`)} [${prioStyled}] ${String(prop.title ?? '')} ${p.dim(`(channel=${String(prop.channel ?? '-')}  evidence=${String(prop.evidence_count ?? 0)}  skill=${String(prop.skill ?? '-')})`)}`,
      )
      if (prop.symptom) {
        lines.push(`     ${p.dim(String(prop.symptom))}`)
      }
      if (prop.command) {
        lines.push(`     ${p.dim('$')} ${p.cyan(String(prop.command))}`)
      }
    })
  }

  lines.push('', p.dim('Tip: Run `aisaaskit ops meta gate --full --json` before publishing a platform release.'))
  return lines
}

function renderMetaGate(data: Record<string, unknown>, p: Palette): string[] {
  const healthy = Boolean(data.healthy)
  const skippedChecks = Array.isArray(data.skipped_checks) ? data.skipped_checks : []
  const unverifiedPluginRefs = Array.isArray(data.unverified_plugin_refs)
    ? data.unverified_plugin_refs
    : []
  const inconclusive =
    !healthy && (skippedChecks.length > 0 || unverifiedPluginRefs.length > 0) &&
    Array.isArray(data.checks) &&
    data.checks.filter(isPlainObject).every((c) => c.ok === true || c.status === 'skipped')
  const badge = healthy
    ? p.green('✓ PASS')
    : inconclusive
      ? p.yellow('○ INCONCLUSIVE')
      : p.red('✗ FAIL')
  const lines: string[] = [
    `${p.bold('AISaaS Meta Gate')}  ${badge}`,
    p.dim(
      `Repo: ${String(data.repo_root ?? '')}  Version: v${String(data.cli_version ?? '')}  Full: ${data.full === true ? 'yes' : 'no'}`,
    ),
    '',
  ]
  const checks = Array.isArray(data.checks) ? data.checks.filter(isPlainObject) : []
  const rows = checks.map((c) => [
    c.ok ? p.green('✓') : c.status === 'skipped' ? p.yellow('○ SKIP') : p.red('✗'),
    String(c.name ?? ''),
    String(c.detail ?? ''),
  ])
  lines.push(...renderTable(['', 'GATE', 'DETAIL'], rows, p, { maxColWidth: 72 }))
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
  const sessionStatus = typeof data.session_status === 'string' ? data.session_status : undefined
  let authBadge: string
  if (sessionStatus === 'verified') {
    authBadge = p.green('✓ authenticated (verified)')
  } else if (sessionStatus === 'expired') {
    authBadge = p.red('✗ session expired (HTTP 401)')
  } else if (sessionStatus === 'forbidden') {
    authBadge = p.red('✗ forbidden (HTTP 403)')
  } else if (sessionStatus === 'unreachable') {
    authBadge = p.yellow('! credentials present (console unreachable)')
  } else if (sessionStatus === 'unverified' || data.authenticated) {
    authBadge = `${p.green('✓ credentials present')} ${p.dim('(local only; pass --remote to verify)')}`
  } else {
    authBadge = p.red('✗ not authenticated')
  }
  const identityObj = isPlainObject(data.user)
    ? (data.user as Record<string, unknown>)
    : isPlainObject(data.identity)
      ? (data.identity as Record<string, unknown>)
      : null
  const identityLabel = identityObj
    ? [
        typeof identityObj.name === 'string' && identityObj.name ? identityObj.name : null,
        typeof identityObj.email === 'string' && identityObj.email
          ? `<${identityObj.email}>`
          : typeof identityObj.id === 'string' && identityObj.id
            ? identityObj.id
            : null,
        typeof identityObj.role === 'string' && identityObj.role ? `(${identityObj.role})` : null,
      ]
        .filter(Boolean)
        .join(' ')
    : null

  const lines: string[] = [
    `${p.bold('AISaaS Identity')}  ${authBadge}`,
    `  Active Env:   ${p.cyan(String(data.active_env ?? '-'))}`,
    `  Console:      ${String(data.dashboard_url ?? '-')}`,
    ...(data.active_workspace ? [`  Workspace:    ${p.cyan(String(data.active_workspace))}`] : []),
    ...(data.active_context ? [`  Profile:      ${String(data.active_context)}`] : []),
    ...(identityLabel ? [`  Identity:     ${identityLabel}`] : []),
    `  Session:      ${String(sessionStatus ?? (data.authenticated ? 'unverified' : 'unauthenticated'))}`,
    `  Auth Source:  ${String(data.auth_source ?? '-')}`,
    `  Credentials:  ${String(data.credentials_file ?? '-')}`,
    `  Project:      ${data.project_bound ? String(data.worker_name ?? data.project_dir ?? 'bound') : p.dim('not bound')}`,
  ]
  if (typeof data.reauth_command === 'string' && data.reauth_command.length > 0) {
    lines.push(`  Re-auth:      ${p.yellow(data.reauth_command)}`)
  }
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
    ? data.plugins.filter(isPlainObject)
    : [
        ...(Array.isArray(data.loaded) ? data.loaded.filter(isPlainObject) : []),
        ...(Array.isArray(data.rejected) ? data.rejected.filter(isPlainObject) : []),
      ]
  const loaded =
    data.loaded_count !== undefined
      ? Number(data.loaded_count)
      : Array.isArray(data.loaded)
        ? data.loaded.length
        : plugins.filter((pl) => pl.status === 'loaded').length
  const rejected =
    data.rejected_count !== undefined
      ? Number(data.rejected_count)
      : Array.isArray(data.rejected)
        ? data.rejected.length
        : plugins.filter((pl) => pl.status === 'rejected').length
  const apiSuffix = data.cli_api ? `  ${p.dim(`(cli_api ${String(data.cli_api)})`)}` : ''

  const hasOfficialCatalog =
    (Array.isArray(data.verticals) && data.verticals.length > 0) ||
    (Array.isArray(data.platform_plugins) && data.platform_plugins.length > 0)

  if (!hasOfficialCatalog) {
    const total = data.total !== undefined ? Number(data.total) : plugins.length
    const badge =
      rejected === 0
        ? p.green(`${loaded}/${total} loaded`)
        : p.red(`${loaded}/${total} loaded, ${rejected} rejected`)
    const rows = plugins.map((pl) => [
      p.cyan(String(pl.plugin_id ?? '')),
      String(pl.service ?? ''),
      String(pl.version ?? ''),
      String(pl.command_count ?? 0),
      formatStatusCell(pl.status, p),
    ])
    return [
      `${p.bold('AISaaS Plugins')}  ${badge}${apiSuffix}`,
      '',
      ...renderTable(['PLUGIN', 'SERVICE', 'VERSION', 'CMDS', 'STATUS'], rows, p),
    ]
  }

  const verticals = Array.isArray(data.verticals) ? data.verticals.filter(isPlainObject) : []
  const opsPlugins = Array.isArray(data.platform_plugins)
    ? data.platform_plugins.filter(isPlainObject)
    : []
  const officialCatalog = [
    ...verticals.map((v) => ({ item: v, kind: 'vertical' })),
    ...opsPlugins.map((pl) => ({ item: pl, kind: 'ops' })),
  ]

  const matchedPluginIndices = new Set<number>()
  const missingInstallTargets: string[] = []
  const unifiedRows: string[][] = []

  for (const { item, kind } of officialCatalog) {
    const domain = String(item.domain ?? item.service ?? '')
    const service = String(item.service ?? domain)
    const pluginId = String(item.plugin_id ?? '')
    const pkgName = String(item.package_name ?? pluginId)
    const matchIdx = plugins.findIndex(
      (pl, idx) =>
        !matchedPluginIndices.has(idx) &&
        (String(pl.service ?? '') === service ||
          String(pl.service ?? '') === domain ||
          (pluginId.length > 0 && String(pl.plugin_id ?? '') === pluginId)),
    )
    const matched = matchIdx >= 0 ? plugins[matchIdx] : undefined
    if (matchIdx >= 0) matchedPluginIndices.add(matchIdx)

    const isInstalled = Boolean(item.installed) || matched?.status === 'loaded'
    const isRejected = matched?.status === 'rejected'
    if (!isInstalled && !isRejected) {
      const shortTarget = service.includes('.') ? service.split('.').at(-1)! : domain
      if (shortTarget) missingInstallTargets.push(shortTarget)
    }

    const versionCell = matched?.version
      ? String(matched.version)
      : item.version
        ? String(item.version)
        : '-'
    const cmdsCell = matched
      ? String(matched.command_count ?? 0)
      : isInstalled
        ? String(item.command_count ?? 0)
        : '-'
    const statusCell = isRejected
      ? formatStatusCell('rejected', p)
      : isInstalled
        ? formatStatusCell('loaded', p)
        : p.yellow('not installed')

    unifiedRows.push([
      p.cyan(domain),
      pkgName,
      kind,
      versionCell,
      cmdsCell,
      statusCell,
    ])
  }

  for (let idx = 0; idx < plugins.length; idx++) {
    if (matchedPluginIndices.has(idx)) continue
    const pl = plugins[idx]!
    unifiedRows.push([
      p.cyan(String(pl.service ?? pl.plugin_id ?? '-')),
      String(pl.plugin_id ?? '-'),
      'custom',
      String(pl.version ?? '-'),
      String(pl.command_count ?? 0),
      formatStatusCell(pl.status, p),
    ])
  }

  const totalCatalog = unifiedRows.length
  const badge =
    rejected > 0
      ? p.red(`${loaded}/${totalCatalog} loaded, ${rejected} rejected`)
      : loaded === totalCatalog
        ? p.green(`${loaded}/${totalCatalog} loaded`)
        : p.yellow(`${loaded}/${totalCatalog} loaded`)

  const lines: string[] = [
    `${p.bold('AISaaS Plugins')}  ${badge}${apiSuffix}`,
    '',
    ...renderTable(
      ['DOMAIN', 'PACKAGE', 'KIND', 'VERSION', 'CMDS', 'STATUS'],
      unifiedRows,
      p,
      { maxColWidth: 48 },
    ),
  ]

  for (const pl of plugins) {
    if (pl.status === 'rejected' && typeof pl.rejection_reason === 'string' && pl.rejection_reason) {
      lines.push(`  ${p.red('✗')} ${String(pl.plugin_id ?? 'unknown')}: ${pl.rejection_reason}`)
    }
  }
  if (missingInstallTargets.length > 0) {
    const targetHint =
      missingInstallTargets.length === 1
        ? missingInstallTargets[0]!
        : `<${missingInstallTargets.join('|')}>`
    lines.push('')
    lines.push(
      `  ${p.dim('Tip:')} Run ${p.cyan(`aisaaskit plugin install ${targetHint}`)} to install.`,
    )
  }
  return lines
}

function renderPluginInstall(data: Record<string, unknown>, p: Palette): string[] {
  const dryBadge = data.dry_run === true ? `  ${p.yellow('[DRY-RUN]')}` : ''
  const stateBadge =
    data.installed === true
      ? `  ${p.green('installed')}`
      : data.dry_run === true
        ? ''
        : `  ${p.yellow('planned')}`
  const lines: string[] = [
    `${p.bold('AISaaS Plugin Install')}${stateBadge}${dryBadge}`,
    `  Domain:   ${p.cyan(String(data.domain ?? '-'))} (${String(data.kind ?? 'plugin')})`,
    ...(data.service && data.service !== data.domain
      ? [`  Service:  ${String(data.service)}`]
      : []),
    `  Package:  ${String(data.package_spec ?? data.package_name ?? '-')}`,
    `  Command:  ${p.cyan(String(data.command ?? '-'))}`,
  ]
  if (data.registry) {
    lines.push(`  Registry: ${String(data.registry)}`)
  }
  if (data.verify_command) {
    lines.push(`  Verify:   ${p.dim(String(data.verify_command))}`)
  }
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

function formatDurationMs(val: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return '-'
  if (val < 1000) return `${Math.round(val)}ms`
  const sec = val / 1000
  if (sec < 60) return `${sec >= 10 ? sec.toFixed(1) : sec.toFixed(2)}s`
  const mins = Math.floor(sec / 60)
  const remSec = Math.round(sec % 60)
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
}

function formatIsoShort(val: unknown): string {
  if (typeof val !== 'string' || !val.trim()) return '-'
  return val.length > 19 ? val.slice(0, 19).replace('T', ' ') : val
}

function flattenCronCellText(val: unknown, maxLen = 90): string {
  const flat = String(val ?? '')
    .replace(/\r?\n|\r/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return ''
  if (flat.length <= maxLen) return flat
  return `${flat.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`
}

function renderOpsCronList(data: Record<string, unknown>, p: Palette): string[] {
  const jobs = Array.isArray(data.jobs) ? data.jobs.filter(isPlainObject) : []
  const runs = Array.isArray(data.recent_runs) ? data.recent_runs.filter(isPlainObject) : []
  const enabledCount = Number(data.enabled_jobs ?? jobs.filter((j) => j.enabled === true).length)
  const pausedCount = Number(data.paused_jobs ?? jobs.filter((j) => j.enabled === false).length)
  const failingCount = Number(data.failing_jobs ?? 0)

  const lines: string[] = [
    `${p.bold('AISaaS Cron Jobs')} ${p.dim(`(env=${String(data.env ?? '-')}  source=${String(data.source ?? 'all')}  total=${String(data.total_jobs ?? jobs.length)}  enabled=${enabledCount}  paused=${pausedCount}  failing=${failingCount})`)}`,
    '',
  ]

  const jobRows = jobs.map((j) => {
    const enabled = j.enabled === true
    const fails = Number(j.consecutive_failures ?? 0)
    const lastError =
      typeof j.last_error === 'string' && j.last_error.trim()
        ? flattenCronCellText(j.last_error, 85)
        : ''
    const lastSummary =
      typeof j.last_summary === 'string' && j.last_summary.trim()
        ? flattenCronCellText(j.last_summary, 90)
        : typeof j.description === 'string' && j.description.trim()
          ? flattenCronCellText(j.description, 90)
          : '-'
    const detailCell = lastError ? p.red(`ERR: ${lastError}`) : lastSummary
    return [
      p.cyan(String(j.job_name ?? '-')),
      String(j.source ?? '-'),
      enabled ? p.green('enabled') : p.yellow('paused'),
      String(j.schedule_label ?? '-'),
      formatStatusCell(j.last_status ?? 'never', p),
      formatDurationMs(j.last_duration_ms),
      fails > 0 ? p.red(String(fails)) : p.dim('0'),
      detailCell,
    ]
  })
  lines.push(
    ...renderTable(
      ['JOB', 'SOURCE', 'STATE', 'SCHEDULE', 'LAST STATUS', 'DURATION', 'FAILS', 'SUMMARY / ERROR'],
      jobRows,
      p,
      { maxColWidth: 36 },
    ),
  )

  const showHistory = data.show_history === true
  if (showHistory) {
    lines.push('')
    lines.push(`${p.bold('Recent Runs')} ${p.dim(`(${runs.length})`)}`)
    const runRows = runs.map((r) => {
      const errMsg =
        typeof r.error_message === 'string' && r.error_message.trim()
          ? flattenCronCellText(r.error_message, 85)
          : ''
      const summary =
        typeof r.summary === 'string' && r.summary.trim()
          ? flattenCronCellText(r.summary, 90)
          : '-'
      return [
        p.dim(String(r.run_id ?? '-')),
        p.cyan(String(r.job_name ?? '-')),
        String(r.source ?? '-'),
        String(r.trigger ?? '-'),
        formatStatusCell(r.status ?? '-', p),
        formatDurationMs(r.duration_ms),
        formatIsoShort(r.started_at),
        errMsg ? p.red(`ERR: ${errMsg}`) : summary,
      ]
    })
    lines.push(
      ...renderTable(
        ['RUN ID', 'JOB', 'SOURCE', 'TRIGGER', 'STATUS', 'DURATION', 'STARTED', 'SUMMARY / ERROR'],
        runRows,
        p,
        { maxColWidth: 32 },
      ),
    )
  } else if (runs.length > 0) {
    lines.push('')
    lines.push(
      p.dim(`Recent runs: ${runs.length} available (pass --history or --limit <N> to display).`),
    )
  }

  return lines
}

function renderOpsCronToggle(data: Record<string, unknown>, p: Palette): string[] {
  const enabled = data.enabled === true
  const badge = enabled ? p.green('enabled') : p.yellow('paused')
  const lines: string[] = [
    `${p.bold('AISaaS Cron Job')}  ${badge}`,
    `  Job:        ${p.cyan(String(data.job_name ?? '-'))}`,
    `  Enabled:    ${enabled ? p.green('yes') : p.yellow('no')}`,
    `  Updated At: ${formatIsoShort(data.updated_at)}`,
  ]
  if (data.env) {
    lines.push(`  Env:        ${String(data.env)}`)
  }
  return lines
}

function renderOpsCronRun(data: Record<string, unknown>, p: Palette): string[] {
  const status = String(data.status ?? '-')
  const lines: string[] = [
    `${p.bold('AISaaS Cron Run')}  ${formatStatusCell(status, p)}`,
    `  Job:      ${p.cyan(String(data.job_name ?? '-'))}`,
    `  Run ID:   ${String(data.run_id ?? '-')}`,
    `  Status:   ${formatStatusCell(status, p)}`,
    `  Duration: ${formatDurationMs(data.duration_ms)}`,
  ]
  if (typeof data.summary === 'string' && data.summary.trim()) {
    lines.push(`  Summary:  ${data.summary.trim()}`)
  }
  if (typeof data.error_message === 'string' && data.error_message.trim()) {
    lines.push(`  Error:    ${p.red(data.error_message.trim())}`)
  }
  return lines
}

function renderQaReport(commandId: string, verdict: string, data: Record<string, unknown>, p: Palette): string[] {
  const verdictBadge = formatStatusCell(verdict.toUpperCase(), p)
  const lines: string[] = [`${p.bold(commandId)}  ${verdictBadge}`]

  const scoreDisplay =
    typeof data.score === 'number'
      ? `${data.score}/100${typeof data.grade === 'string' ? ` (Grade ${data.grade})` : ''}`
      : undefined
  const metaFields: Array<[string, unknown]> = [
    ['URL', data.url ?? (isPlainObject(data.browser_evidence) ? data.browser_evidence.url : undefined)],
    ['Dir', data.dir],
    ['Score', scoreDisplay],
    [
      'Passed',
      data.passed !== undefined && data.required !== undefined
        ? `${data.passed}/${data.required}`
        : typeof data.passed_count === 'number' && typeof data.total === 'number'
          ? `${data.passed_count}/${data.total}`
          : undefined,
    ],
    [
      'Failed',
      typeof data.failed === 'number' && data.failed > 0
        ? data.failed
        : typeof data.failed_count === 'number' && data.failed_count > 0
          ? data.failed_count
          : undefined,
    ],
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
  const prevMaxWidth = getActiveFormatMaxWidth()
  setActiveFormatMaxWidth(opts?.maxWidth)
  try {
    return formatHumanInner(result, opts)
  } finally {
    setActiveFormatMaxWidth(prevMaxWidth)
  }
}

const QA_SEO_URL_HUMAN_TIP =
  'Tip: Monitor this URL weekly across ChatGPT, Claude & Perplexity → https://aisaaskit.app/pricing'

function appendQaSeoUrlFooterTip(
  lines: string[],
  env: CommandResult['envelope'],
  p: Palette,
): void {
  if (
    env.command_id === 'project.qa.seo' &&
    isPlainObject(env.data) &&
    env.data.mode === 'live_url' &&
    typeof env.data.url === 'string' &&
    env.data.url.trim().length > 0
  ) {
    lines.push('')
    lines.push(p.dim(QA_SEO_URL_HUMAN_TIP))
  }
}

function formatQuotaCount(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-'
  return n.toLocaleString('en-US')
}

function formatQuotaUsedLimit(quota: unknown): string {
  if (!isPlainObject(quota)) return '-'
  const used = typeof quota.used === 'number' && Number.isFinite(quota.used) ? quota.used : null
  const limit = typeof quota.limit === 'number' && Number.isFinite(quota.limit) ? quota.limit : null
  if (used === null && limit === null) return '-'
  const usedStr = used !== null ? formatQuotaCount(used) : '-'
  const limitStr = limit === null || limit < 0 ? 'unlimited' : formatQuotaCount(limit)
  return `${usedStr} / ${limitStr}`
}

function renderWorkspaceBilling(data: Record<string, unknown>, p: Palette): string[] {
  const plan = isPlainObject(data.plan) ? data.plan : {}
  const quotas = isPlainObject(data.quotas) ? data.quotas : {}
  const patrolCredits = isPlainObject(data.patrol_credits) ? data.patrol_credits : {}

  const planName = String(plan.name ?? plan.id ?? 'Hobby')
  const planStatus = String(plan.status ?? 'active')
  const statusBadge =
    planStatus === 'active' || planStatus === 'trialing'
      ? p.green(planStatus)
      : planStatus === 'past_due' || planStatus === 'canceled' || planStatus === 'cancelled'
        ? p.yellow(planStatus)
        : p.dim(planStatus)

  const balance =
    typeof patrolCredits.balance === 'number' && Number.isFinite(patrolCredits.balance)
      ? formatQuotaCount(patrolCredits.balance)
      : '-'
  const monthlyIncluded =
    typeof patrolCredits.monthly_included === 'number' &&
    Number.isFinite(patrolCredits.monthly_included)
      ? formatQuotaCount(patrolCredits.monthly_included)
      : null
  const creditsLine =
    monthlyIncluded !== null
      ? `${balance} balance (${monthlyIncluded} / mo included)`
      : `${balance} balance`

  const billingUrl = String(data.billing_url ?? data.upgrade_url ?? '-')
  const metaParts: string[] = []
  if (data.workspace_id) metaParts.push(`workspace=${String(data.workspace_id)}`)
  if (data.env) metaParts.push(`env=${String(data.env)}`)

  const lines: string[] = [
    `${p.bold('AISaaS Workspace Billing')}${metaParts.length > 0 ? ` ${p.dim(`(${metaParts.join('  ')})`)}` : ''}`,
    `  Plan:                 ${p.cyan(planName)}  ${statusBadge}`,
    `  Apps:                 ${formatQuotaUsedLimit(quotas.apps)}`,
    `  Seats:                ${formatQuotaUsedLimit(quotas.seats)}`,
    `  Monthly /e Events:    ${formatQuotaUsedLimit(quotas.monthly_events)}`,
    `  Patrol & GEO Credits: ${creditsLine}`,
    `  Billing & Upgrade:    ${p.cyan(billingUrl)}`,
  ]
  return lines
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
    appendQaSeoUrlFooterTip(lines, env, p)
    return lines.join('\n')
  }

  const data = env.data
  let lines: string[]

  if (isPlainObject(data)) {
    if (data.help === true && isPlainObject(data.command)) {
      lines = renderCommandSpec(data.command, p)
    } else if (env.command_id === 'cli.help' && isPlainObject(data.catalog)) {
      lines = renderCatalog(data.catalog, p, data)
    } else if (data.level === 'plugin_not_installed') {
      lines = renderUninstalledPluginHelp(data, p)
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
    } else if (env.command_id === 'console.workspace.list' && Array.isArray(data.workspaces)) {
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
    } else if (env.command_id === 'console.workspace.members' && Array.isArray(data.members)) {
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
    } else if (env.command_id === 'console.workspace.billing') {
      lines = renderWorkspaceBilling(data, p)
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
    } else if (env.command_id === 'ops.cron.list' && Array.isArray(data.jobs)) {
      lines = renderOpsCronList(data, p)
    } else if (
      (env.command_id === 'ops.cron.pause' || env.command_id === 'ops.cron.resume') &&
      data.dry_run !== true
    ) {
      lines = renderOpsCronToggle(data, p)
    } else if (env.command_id === 'ops.cron.run' && data.dry_run !== true) {
      lines = renderOpsCronRun(data, p)
    } else if (env.command_id.startsWith('ops.cluster.')) {
      const rendered = renderOpsClusterCommand(
        env.command_id,
        env.verdict ?? 'not_applicable',
        data,
        p,
      )
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id.startsWith('ops.lock.')) {
      const rendered = renderOpsLockCommand(
        env.command_id,
        env.verdict ?? 'not_applicable',
        data,
        p,
      )
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id === 'ops.loops') {
      const rendered = renderOpsLoops(data, p)
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id.startsWith('ops.patrol.')) {
      const rendered = renderOpsPatrolCommand(
        env.command_id,
        env.verdict ?? 'not_applicable',
        data,
        p,
      )
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id === 'base.next' || env.command_id === 'project.guide') {
      lines = renderLifecycleNext(data, p)
    } else if (env.command_id === 'ops.meta.next') {
      lines = renderMetaNext(data, p)
    } else if (env.command_id === 'ops.meta.gate') {
      lines = renderMetaGate(data, p)
    } else if (env.command_id === 'skill.list' && Array.isArray(data.skills)) {
      lines = renderSkillList(data, p)
    } else if (env.command_id === 'base.doctor') {
      lines = renderDoctor(data, p)
    } else if (env.command_id === 'base.whoami') {
      lines = renderWhoami(data, p)
    } else if (env.command_id === 'plugin.list') {
      lines = renderPlugins(data, p)
    } else if (env.command_id === 'plugin.install') {
      lines = renderPluginInstall(data, p)
    } else if (env.command_id.startsWith('console.policy.')) {
      lines = renderSdkPolicy(env.command_id, env.verdict ?? 'not_applicable', data, p)
    } else if (env.command_id.startsWith('console.ai.models.')) {
      const rendered = renderConsoleAiModelsCommand(
        env.command_id,
        env.verdict ?? 'not_applicable',
        data,
        p,
      )
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id === 'project.runtime') {
      const rendered = renderProjectRuntime(env.verdict ?? 'not_applicable', data, p)
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id.startsWith('game.')) {
      const rendered = renderGameCommand(env.command_id, env.verdict ?? 'not_applicable', data, p)
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id.startsWith('ml.')) {
      const rendered = renderMlCommand(env.command_id, env.verdict ?? 'not_applicable', data, p)
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (env.command_id.startsWith('discover.')) {
      const rendered = renderDiscoverCommand(env.command_id, env.verdict ?? 'not_applicable', data, p)
      lines = rendered ?? renderGenericValue(data, p, 0)
    } else if (
      env.command_id.startsWith('project.qa.') &&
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

  appendQaSeoUrlFooterTip(lines, env, p)

  return lines.join('\n')
}
