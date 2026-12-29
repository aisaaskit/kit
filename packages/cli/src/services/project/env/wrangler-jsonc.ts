import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import {
  CANONICAL_DASHBOARD_SERVICE_NAME,
  DEPRECATED_DASHBOARD_SERVICE_NAME,
  WRANGLER_ANSI_RE,
  WRANGLER_ERROR_PRIORITY_RE,
  WRANGLER_NOISE_LINE_RE,
  type DeprecatedDashboardServiceBinding,
  type EnvResourceSummary,
  type QueueConsumerBinding,
  type QueueProducerBinding,
  type ResolvedWranglerEnvArgs,
  type WranglerBindingConfig,
  type WranglerConfig,
  type WranglerServiceBinding,
  type WranglerTomlSection,
} from './types.js'
function extractEnvSummary(env: TargetEnv, cfg: WranglerBindingConfig, baseName: string): EnvResourceSummary {
  const d1Ids = (cfg.d1_databases ?? [])
    .map((d) => d.database_id ?? '')
    .filter((x) => x.length > 0)
  const r2Buckets = (cfg.r2_buckets ?? [])
    .map((r) => r.bucket_name ?? '')
    .filter((x) => x.length > 0)
  const kvIds = (cfg.kv_namespaces ?? []).map((k) => k.id ?? '').filter((x) => x.length > 0)

  const queueProducers: QueueProducerBinding[] = (cfg.queues?.producers ?? [])
    .map((q) => ({
      binding: (q.binding ?? '').trim(),
      queue: (q.queue ?? '').trim(),
    }))
    .filter((q) => q.queue.length > 0)

  const queueConsumers: QueueConsumerBinding[] = (cfg.queues?.consumers ?? [])
    .map((q) => ({
      queue: (q.queue ?? '').trim(),
      ...(q.max_batch_size !== undefined ? { max_batch_size: q.max_batch_size } : {}),
      ...(q.max_batch_timeout !== undefined ? { max_batch_timeout: q.max_batch_timeout } : {}),
      ...(q.max_retries !== undefined ? { max_retries: q.max_retries } : {}),
      ...(q.dead_letter_queue ? { dead_letter_queue: q.dead_letter_queue } : {}),
    }))
    .filter((q) => q.queue.length > 0)

  const queues = Array.from(
    new Set([
      ...queueProducers.map((q) => q.queue),
      ...queueConsumers.map((q) => q.queue),
    ]),
  )

  const crons = (cfg.triggers?.crons ?? [])
    .map((c) => (typeof c === 'string' ? c.trim() : ''))
    .filter((c) => c.length > 0)

  const vars = cfg.vars ?? {}
  return {
    env,
    worker_name: cfg.name ?? `${baseName}-${env}`,
    d1_ids: d1Ids,
    r2_buckets: r2Buckets,
    kv_ids: kvIds,
    queues,
    queue_bindings: {
      producers: queueProducers,
      consumers: queueConsumers,
    },
    crons,
    vars_keys: Object.keys(vars).sort(),
    vars,
  }
}
function stripTomlLineComment(rawLine: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    if (quote === '"') {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') {
      return rawLine.slice(0, i)
    }
  }
  return rawLine
}

function parseWranglerToml(content: string): WranglerConfig {
  const root: WranglerConfig = {}
  let currentEnv: string | null = null
  let currentSection: WranglerTomlSection = 'root'
  let currentItem: Record<string, unknown> | null = null
  let inCronsArray = false

  const getTarget = (): WranglerBindingConfig => {
    if (!currentEnv) return root
    root.env = root.env ?? {}
    root.env[currentEnv] = root.env[currentEnv] ?? {}
    return root.env[currentEnv]
  }

  const pushCronStrings = (fragment: string): void => {
    const target = getTarget()
    target.triggers = target.triggers ?? {}
    target.triggers.crons = target.triggers.crons ?? []
    for (const m of fragment.matchAll(/['"]([^'"]+)['"]/g)) {
      const val = m[1]?.trim()
      if (val) target.triggers.crons.push(val)
    }
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlLineComment(rawLine).trim()
    if (!line) continue

    if (inCronsArray) {
      const closeIdx = line.indexOf(']')
      if (closeIdx >= 0) {
        pushCronStrings(line.slice(0, closeIdx))
        inCronsArray = false
      } else {
        pushCronStrings(line)
      }
      continue
    }

    const arrHeader = /^\[\[([^\]]+)\]\]$/.exec(line)
    if (arrHeader) {
      const path = arrHeader[1].trim()
      const envMatch =
        /^env\.([a-zA-Z0-9_-]+)\.(d1_databases|r2_buckets|kv_namespaces|services|queues\.producers|queues\.consumers)$/.exec(
          path,
        )
      if (envMatch) {
        currentEnv = envMatch[1]
        currentSection = envMatch[2].replace('.', '_') as WranglerTomlSection
      } else if (
        path === 'd1_databases' ||
        path === 'r2_buckets' ||
        path === 'kv_namespaces' ||
        path === 'services' ||
        path === 'queues.producers' ||
        path === 'queues.consumers'
      ) {
        currentEnv = null
        currentSection = path.replace('.', '_') as WranglerTomlSection
      } else {
        currentItem = null
        currentSection = 'other'
        continue
      }
      const target = getTarget()
      const item: Record<string, unknown> = {}
      if (currentSection === 'd1_databases') {
        target.d1_databases = target.d1_databases ?? []
        target.d1_databases.push(item as { binding: string; database_name?: string; database_id?: string })
      } else if (currentSection === 'r2_buckets') {
        target.r2_buckets = target.r2_buckets ?? []
        target.r2_buckets.push(item as { binding: string; bucket_name?: string })
      } else if (currentSection === 'kv_namespaces') {
        target.kv_namespaces = target.kv_namespaces ?? []
        target.kv_namespaces.push(item as { binding: string; id?: string; preview_id?: string })
      } else if (currentSection === 'services') {
        target.services = target.services ?? []
        target.services.push(item as WranglerServiceBinding)
      } else if (currentSection === 'queues_producers') {
        target.queues = target.queues ?? {}
        target.queues.producers = target.queues.producers ?? []
        target.queues.producers.push(item as { binding: string; queue?: string })
      } else if (currentSection === 'queues_consumers') {
        target.queues = target.queues ?? {}
        target.queues.consumers = target.queues.consumers ?? []
        target.queues.consumers.push(item as { queue?: string })
      }
      currentItem = item
      continue
    }

    const tblHeader = /^\[([^\]]+)\]$/.exec(line)
    if (tblHeader) {
      currentItem = null
      const path = tblHeader[1].trim()
      const envVars = /^env\.([a-zA-Z0-9_-]+)\.vars$/.exec(path)
      const envTriggers = /^env\.([a-zA-Z0-9_-]+)\.triggers$/.exec(path)
      const envOnly = /^env\.([a-zA-Z0-9_-]+)$/.exec(path)
      if (envVars) {
        currentEnv = envVars[1]
        currentSection = 'vars'
        getTarget()
      } else if (envTriggers) {
        currentEnv = envTriggers[1]
        currentSection = 'triggers'
        getTarget()
      } else if (envOnly) {
        currentEnv = envOnly[1]
        currentSection = 'root'
        getTarget()
      } else if (path === 'vars') {
        currentEnv = null
        currentSection = 'vars'
      } else if (path === 'triggers') {
        currentEnv = null
        currentSection = 'triggers'
      } else {
        currentSection = 'other'
      }
      continue
    }

    if (currentSection === 'triggers') {
      const cronsMatch = /^crons\s*=\s*\[(.*)$/.exec(line)
      if (cronsMatch) {
        const rest = cronsMatch[1]
        const target = getTarget()
        target.triggers = target.triggers ?? {}
        target.triggers.crons = []
        const closeIdx = rest.indexOf(']')
        if (closeIdx >= 0) {
          pushCronStrings(rest.slice(0, closeIdx))
        } else {
          pushCronStrings(rest)
          inCronsArray = true
        }
        continue
      }
    }

    const kv = /^([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line)
    if (kv) {
      const key = kv[1]!
      const val = kv[2] ?? kv[3] ?? ''
      if (currentItem) {
        currentItem[key] = val
      } else if (currentSection === 'vars') {
        const target = getTarget()
        target.vars = target.vars ?? {}
        target.vars[key] = val
      } else if (currentSection === 'root' && key === 'name') {
        getTarget().name = val
      }
      continue
    }

    if (currentItem && currentSection === 'queues_consumers') {
      const numKv = /^([a-zA-Z0-9_-]+)\s*=\s*(\d+(?:\.\d+)?)$/.exec(line)
      if (numKv) {
        currentItem[numKv[1]] = Number(numKv[2])
      }
    }
  }

  return root
}
export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw

  // Pass 1: Strip // line comments and /* ... */ block comments outside string literals
  let withoutComments = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1]
    if (inString) {
      withoutComments += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      withoutComments += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i++
      }
      if (i < text.length) {
        withoutComments += text[i]!
      }
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let sawNewline = false
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') {
          withoutComments += '\n'
          sawNewline = true
        }
        i++
      }
      if (!sawNewline) {
        withoutComments += ' '
      }
      i += 1
      continue
    }
    withoutComments += ch
  }

  // Pass 2: Strip trailing commas before } or ] outside string literals
  let cleaned = ''
  inString = false
  escaped = false
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!
    if (inString) {
      cleaned += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (
        j < withoutComments.length &&
        (withoutComments[j] === ' ' ||
          withoutComments[j] === '\t' ||
          withoutComments[j] === '\r' ||
          withoutComments[j] === '\n')
      ) {
        j++
      }
      if (withoutComments[j] === '}' || withoutComments[j] === ']') {
        continue
      }
    }
    cleaned += ch
  }

  return cleaned
}

export function parseWranglerJsonc<T = WranglerConfig>(raw: string): T {
  return JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as T
}
export function loadWranglerConfig(configPath: string): WranglerConfig {
  const raw = readFileSync(configPath, 'utf8')
  if (configPath.endsWith('.toml')) {
    return parseWranglerToml(raw)
  }
  try {
    return parseWranglerJsonc<WranglerConfig>(raw)
  } catch (err) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_PARSE_FAILED',
      category: 'args',
      reason: `Failed to parse Wrangler config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Verify valid JSON/JSONC syntax in your wrangler config file.',
    })
  }
}

export function resolveExplicitOrDefaultWranglerConfig(
  projectDir: string,
  configPathOverride?: string,
): { absolute: string; relative: string; explicit: boolean } | null {
  const trimmed = configPathOverride?.trim()
  if (trimmed) {
    const abs = resolve(projectDir, trimmed)
    if (!existsSync(abs)) {
      throw new CliExecutionError({
        code: 'WRANGLER_CONFIG_NOT_FOUND',
        category: 'args',
        reason: `Explicit --config "${trimmed}" does not exist under "${projectDir}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    return {
      absolute: abs,
      relative: relative(projectDir, abs).split('\\').join('/'),
      explicit: true,
    }
  }
  const auto = resolveWranglerConfigPath(projectDir)
  return auto ? { ...auto, explicit: false } : null
}
export function inspectWranglerNamedEnvBlocks(
  projectDir: string,
  configPathOverride?: string,
): {
  configPath: string | null
  relativePath: string | null
  namedEnvs: string[]
  hasNamedEnvBlocks: boolean
} {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, configPathOverride)
  if (!resolved) {
    return {
      configPath: null,
      relativePath: null,
      namedEnvs: [],
      hasNamedEnvBlocks: false,
    }
  }
  const parsed = loadWranglerConfig(resolved.absolute)
  const namedEnvs = Object.keys(parsed.env ?? {})
    .filter((name) => name.trim().length > 0 && name !== 'local')
    .sort()
  return {
    configPath: resolved.absolute,
    relativePath: resolved.relative,
    namedEnvs,
    hasNamedEnvBlocks: namedEnvs.length > 0,
  }
}

export function getWranglerExplicitEnvPreflightWarning(
  projectDir: string,
  env: TargetEnv | undefined,
  configPathOverride?: string,
): string | null {
  const info = inspectWranglerNamedEnvBlocks(projectDir, configPathOverride)
  if (!info.hasNamedEnvBlocks) return null
  const label = info.relativePath ?? 'wrangler config'
  const envList = info.namedEnvs.join(', ')
  if (!env) {
    return `Preflight warning: ${label} defines named env block(s) [${envList}]; --env was omitted. Pass --env production|sandbox explicitly to avoid targeting the wrong worker.`
  }
  if (env === 'local') {
    return `Preflight warning: ${label} defines named env block(s) [${envList}]; targeting top-level local worker without --env. For remote deploys/secrets pass --env production or --env sandbox.`
  }
  return null
}

export function inspectWranglerEnvironments(
  projectDir: string,
  configPathOverride?: string,
): {
  configPath: string | null
  environments: EnvResourceSummary[]
} {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, configPathOverride)
  if (!resolved) {
    return { configPath: null, environments: [] }
  }
  const configPath = resolved.absolute

  const parsed = loadWranglerConfig(configPath)
  const baseName = parsed.name ?? 'aisaas-app'
  const environments: EnvResourceSummary[] = []

  // Local defaults to top-level bindings or env.local
  const localCfg = parsed.env?.local ?? parsed
  environments.push(extractEnvSummary('local', localCfg, baseName))

  if (parsed.env?.sandbox) {
    environments.push(extractEnvSummary('sandbox', parsed.env.sandbox, baseName))
  }
  if (parsed.env?.production) {
    environments.push(extractEnvSummary('production', parsed.env.production, baseName))
  }

  return { configPath, environments }
}
export function resolveEnvBaseUrl(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  effectiveCfg?: WranglerBindingConfig,
): string | null {
  const normalizeUrl = (raw?: string | null): string | null => {
    if (!raw) return null
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed) return null
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) return `https://${trimmed}`
    return null
  }

  const fromReleases = (): string | null => {
    for (const relFile of [
      resolve(projectDir, '.aisaas', 'state', 'releases.json'),
      resolve(projectDir, '.aisaas', 'releases.json'),
    ]) {
      if (!existsSync(relFile)) continue
      try {
        const parsed = JSON.parse(readFileSync(relFile, 'utf8')) as unknown
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
            ? (parsed as { releases: unknown[] }).releases
            : []
        const envMatches = (
          list as Array<{
            env?: string
            deployed_url?: string
            worker_url?: string
            preview_url?: string
            url?: string
            deployed_at?: string
            created_at?: string
          }>
        )
          .filter((r) => {
            if (r.env !== env) return false
            const candidate = r.deployed_url ?? r.worker_url ?? r.preview_url ?? r.url
            return typeof candidate === 'string' && candidate.trim().length > 0
          })
          .sort((a, b) => {
            const ta = Date.parse(a.deployed_at ?? a.created_at ?? '')
            const tb = Date.parse(b.deployed_at ?? b.created_at ?? '')
            if (Number.isNaN(ta) || Number.isNaN(tb)) return 0
            return ta - tb
          })
        const latest = envMatches[envMatches.length - 1]
        const url = normalizeUrl(
          latest?.deployed_url ?? latest?.worker_url ?? latest?.preview_url ?? latest?.url,
        )
        if (url) return url
      } catch {
        // ignore malformed releases file
      }
    }
    return null
  }

  const fromConfig = (): string | null => {
    const cfgPath = resolve(projectDir, 'aisaas.config.ts')
    if (!existsSync(cfgPath)) return null
    const content = readFileSync(cfgPath, 'utf8')
    const domainMatch = content.match(new RegExp(`${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))
    return normalizeUrl(domainMatch?.[1])
  }

  const fromWranglerRoutes = (): string | null => {
    for (const route of effectiveCfg?.routes ?? []) {
      const pattern = typeof route === 'string' ? route : route?.pattern
      if (!pattern) continue
      const cleanHost = pattern.replace(/\/\*$/, '').replace(/^https?:\/\//i, '').split('/')[0]
      const url = normalizeUrl(cleanHost)
      if (url) return url
    }
    return null
  }

  const fromWranglerVars = (): string | null => {
    for (const k of ['APP_URL', 'SITE_URL', 'PUBLIC_SITE_URL']) {
      const url = normalizeUrl(effectiveCfg?.vars?.[k])
      if (url) return url
    }
    return null
  }

  if (env === 'sandbox') {
    // New sandbox apps live on *.workers.dev before custom DNS exists:
    // prioritize latest sandbox deployed_url -> wrangler sandbox route -> aisaas.config.ts -> wrangler vars.
    return fromReleases() ?? fromWranglerRoutes() ?? fromConfig() ?? fromWranglerVars()
  }

  // Production: prioritize configured custom domain -> wrangler route -> latest recorded release -> wrangler vars.
  return fromConfig() ?? fromWranglerRoutes() ?? fromReleases() ?? fromWranglerVars()
}
export function inspectDeprecatedDashboardServiceBindings(
  projectDir: string,
  configPathOverride?: string,
): {
  configPath: string | null
  relativeConfigPath: string | null
  bindings: DeprecatedDashboardServiceBinding[]
} {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, configPathOverride)
  if (!resolved) {
    return { configPath: null, relativeConfigPath: null, bindings: [] }
  }
  const parsed = loadWranglerConfig(resolved.absolute)
  const relPath = relative(projectDir, resolved.absolute)
  const bindings: DeprecatedDashboardServiceBinding[] = []

  const collect = (
    services: WranglerServiceBinding[] | undefined,
    scope: string,
    envName: string | null,
  ): void => {
    for (const svc of services ?? []) {
      const serviceName = svc.service?.trim()
      if (serviceName === DEPRECATED_DASHBOARD_SERVICE_NAME) {
        bindings.push({
          file: relPath,
          scope,
          env: envName,
          binding: svc.binding?.trim() || 'DASHBOARD',
          from: DEPRECATED_DASHBOARD_SERVICE_NAME,
          to: CANONICAL_DASHBOARD_SERVICE_NAME,
        })
      }
    }
  }

  collect(parsed.services, 'root', null)
  for (const [envName, envCfg] of Object.entries(parsed.env ?? {})) {
    collect(envCfg?.services, `env.${envName}`, envName)
  }

  return { configPath: resolved.absolute, relativeConfigPath: relPath, bindings }
}

function findDirectJsoncPropertyBlock(
  text: string,
  objectStart: number,
  objectEnd: number,
  targetKey: string,
  openChar: '{' | '[',
): { start: number; end: number } | null {
  const closeChar = openChar === '{' ? '}' : ']'
  let i = objectStart + 1
  const limit = objectEnd - 1
  let depth = 0
  while (i < limit) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const strStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = text[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const strEnd = i
      i++
      if (depth === 0) {
        const keyVal = text.slice(strStart + 1, strEnd)
        let j = i
        while (j < limit && /\s/.test(text[j]!)) j++
        if (text[j] === ':' && keyVal === targetKey) {
          j++
          while (j < limit) {
            if (/\s/.test(text[j]!)) {
              j++
            } else if (text[j] === '/' && text[j + 1] === '/') {
              j += 2
              while (j < limit && text[j] !== '\n') j++
            } else if (text[j] === '/' && text[j + 1] === '*') {
              j += 2
              while (j < limit && !(text[j] === '*' && text[j + 1] === '/')) j++
              j += 2
            } else {
              break
            }
          }
          if (text[j] === openChar) {
            const matchEnd = findMatchingDelimiter(text, j, openChar, closeChar)
            if (matchEnd > j && matchEnd < objectEnd) {
              return { start: j, end: matchEnd + 1 }
            }
          }
        }
      }
      continue
    }
    i++
  }
  return null
}

function listDirectJsoncObjectProperties(
  text: string,
  objectStart: number,
  objectEnd: number,
): Array<{ key: string; start: number; end: number }> {
  const props: Array<{ key: string; start: number; end: number }> = []
  let i = objectStart + 1
  const limit = objectEnd - 1
  let depth = 0
  while (i < limit) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const strStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = text[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const strEnd = i
      i++
      if (depth === 0) {
        const keyVal = text.slice(strStart + 1, strEnd)
        let j = i
        while (j < limit && /\s/.test(text[j]!)) j++
        if (text[j] === ':') {
          j++
          while (j < limit && /\s/.test(text[j]!)) j++
          if (text[j] === '{') {
            const matchEnd = findMatchingDelimiter(text, j, '{', '}')
            if (matchEnd > j && matchEnd < objectEnd) {
              props.push({ key: keyVal, start: j, end: matchEnd + 1 })
              i = matchEnd + 1
              continue
            }
          }
        }
      }
      continue
    }
    i++
  }
  return props
}

function replaceDeprecatedServiceInJsoncObject(objSlice: string): { text: string; replacements: number } {
  let out = ''
  let cursor = 0
  let i = 1
  const limit = objSlice.length - 1
  let depth = 0
  let replacements = 0

  while (i < limit) {
    const ch = objSlice[i]
    const next = objSlice[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && objSlice[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(objSlice[i] === '*' && objSlice[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const keyStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = objSlice[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const keyEnd = i
      i++
      if (depth === 0 && objSlice.slice(keyStart + 1, keyEnd) === 'service') {
        let j = i
        while (j < limit && /\s/.test(objSlice[j]!)) j++
        if (objSlice[j] === ':') {
          j++
          while (j < limit && /\s/.test(objSlice[j]!)) j++
          if (objSlice[j] === '"') {
            const valStart = j
            j++
            let valEscaped = false
            while (j < limit) {
              const c = objSlice[j]
              if (valEscaped) valEscaped = false
              else if (c === '\\') valEscaped = true
              else if (c === '"') break
              j++
            }
            const valEnd = j
            if (objSlice.slice(valStart + 1, valEnd) === DEPRECATED_DASHBOARD_SERVICE_NAME) {
              out += objSlice.slice(cursor, valStart + 1) + CANONICAL_DASHBOARD_SERVICE_NAME
              cursor = valEnd
              replacements++
            }
            i = j + 1
            continue
          }
        }
      }
      continue
    }
    i++
  }

  if (replacements === 0) return { text: objSlice, replacements: 0 }
  out += objSlice.slice(cursor)
  return { text: out, replacements }
}

export function patchDeprecatedDashboardServiceBinding(
  raw: string,
  configPath: string,
): { content: string; patched: boolean; replacements: number } {
  if (configPath.endsWith('.toml')) {
    const sectionRe = /(\[\[(?:env\.[a-zA-Z0-9_-]+\.)?services\]\][\s\S]*?)(?=\r?\n\s*\[|(?![\s\S]))/g
    let replacements = 0
    const updated = raw.replace(sectionRe, (section) =>
      section.replace(
        /^(\s*service\s*=\s*)(['"])aisaas-dashboard-sandbox\2/gm,
        (_match, prefix: string, quote: string) => {
          replacements++
          return `${prefix}${quote}${CANONICAL_DASHBOARD_SERVICE_NAME}${quote}`
        },
      ),
    )
    return { content: updated, patched: replacements > 0, replacements }
  }

  let rootStart = -1
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const next = raw[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '{') {
      rootStart = i
      break
    }
  }
  if (rootStart < 0) return { content: raw, patched: false, replacements: 0 }
  const rootEnd = findMatchingDelimiter(raw, rootStart, '{', '}')
  if (rootEnd <= rootStart) return { content: raw, patched: false, replacements: 0 }

  const serviceArrays: Array<{ start: number; end: number }> = []
  const rootServices = findDirectJsoncPropertyBlock(raw, rootStart, rootEnd + 1, 'services', '[')
  if (rootServices) serviceArrays.push(rootServices)

  const envBlock = findDirectJsoncPropertyBlock(raw, rootStart, rootEnd + 1, 'env', '{')
  if (envBlock) {
    for (const envProp of listDirectJsoncObjectProperties(raw, envBlock.start, envBlock.end)) {
      const envServices = findDirectJsoncPropertyBlock(raw, envProp.start, envProp.end, 'services', '[')
      if (envServices) serviceArrays.push(envServices)
    }
  }

  const edits: Array<{ start: number; end: number; text: string }> = []
  let totalReplacements = 0
  for (const arr of serviceArrays) {
    for (const obj of extractTopLevelObjectsInArray(raw, arr.start, arr.end)) {
      const slice = raw.slice(obj.start, obj.end)
      const replaced = replaceDeprecatedServiceInJsoncObject(slice)
      if (replaced.replacements > 0) {
        edits.push({ start: obj.start, end: obj.end, text: replaced.text })
        totalReplacements += replaced.replacements
      }
    }
  }

  if (edits.length === 0) return { content: raw, patched: false, replacements: 0 }
  edits.sort((a, b) => a.start - b.start)
  let nextContent = ''
  let cursor = 0
  for (const edit of edits) {
    nextContent += raw.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  nextContent += raw.slice(cursor)
  return { content: nextContent, patched: nextContent !== raw, replacements: totalReplacements }
}
export function resolveWranglerEnvArgs(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  opts?: { strictMissingEnv?: boolean; configPath?: string },
): ResolvedWranglerEnvArgs {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
  if (!resolved) {
    return {
      configPath: null,
      workerName: null,
      hasExplicitEnvBlock: false,
      envArgs: ['--env', env],
    }
  }

  const parsed = loadWranglerConfig(resolved.absolute)
  const baseName = parsed.name ?? 'aisaas-app'
  const hasExplicitEnvBlock = Boolean(parsed.env?.[env])
  const hasExplicitMultiEnv = Boolean(parsed.env?.sandbox || parsed.env?.production)

  if (!hasExplicitEnvBlock && hasExplicitMultiEnv && opts?.strictMissingEnv) {
    throw new CliExecutionError({
      code: 'TARGET_ENV_NOT_CONFIGURED',
      category: 'args',
      reason: `Environment "${env}" is not defined in ${resolved.relative}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const envArgs: string[] = ['--config', resolved.relative]
  if (hasExplicitEnvBlock) {
    envArgs.push('--env', env)
  }

  const workerName = hasExplicitEnvBlock
    ? (parsed.env?.[env]?.name ?? `${baseName}-${env}`)
    : !hasExplicitMultiEnv
      ? baseName
      : null

  return {
    configPath: resolved.absolute,
    workerName,
    hasExplicitEnvBlock,
    envArgs,
  }
}
export function formatWranglerErrorTail(
  stdout: string,
  stderr: string,
  maxChars = 1200,
): string {
  const combined = [stdout, stderr].filter((s) => typeof s === 'string' && s.length > 0).join('\n')
  const stripped = combined.replace(WRANGLER_ANSI_RE, '')
  const rawLines = stripped
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))

  const filteredLines = rawLines.filter((line) => {
    const trimmed = line.trim()
    if (!trimmed) return false
    return !WRANGLER_NOISE_LINE_RE.test(trimmed)
  })

  if (filteredLines.length === 0) {
    return stripped.trim().slice(-maxChars)
  }

  const priorityIndices: number[] = []
  for (let i = 0; i < filteredLines.length; i++) {
    if (WRANGLER_ERROR_PRIORITY_RE.test(filteredLines[i]!)) {
      priorityIndices.push(i)
    }
  }

  if (priorityIndices.length > 0) {
    const selectedIndices = new Set<number>()
    for (const idx of priorityIndices) {
      const start = Math.max(0, idx - 1)
      const end = Math.min(filteredLines.length - 1, idx + 4)
      for (let j = start; j <= end; j++) {
        selectedIndices.add(j)
      }
    }
    const ordered = Array.from(selectedIndices)
      .sort((a, b) => a - b)
      .map((i) => filteredLines[i]!)
      .join('\n')
      .trim()
    return ordered.length > maxChars ? ordered.slice(0, maxChars).trimEnd() : ordered
  }

  const joined = filteredLines.join('\n').trim()
  return joined.length > maxChars ? joined.slice(-maxChars).trimStart() : joined
}
export function isPlaceholderD1Id(id?: string): boolean {
  const trimmed = (id ?? '').trim()
  if (!trimmed) return true
  if (/^(?:REPLACE_WITH_|local-|sandbox-|prod-|placeholder|00000000-)/i.test(trimmed)) return true
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(trimmed)) return true
  if (/^0+$/.test(trimmed.replaceAll('-', ''))) return true
  return false
}

export function isPlaceholderKvId(id?: string): boolean {
  const trimmed = (id ?? '').trim()
  if (!trimmed) return true
  if (/^(?:REPLACE_WITH_|REPLACE_ME|TODO|local-|sandbox-|prod-|placeholder|00000000)/i.test(trimmed)) {
    return true
  }
  if (!/^[a-f0-9]{32}$/i.test(trimmed)) return true
  if (/^0+$/.test(trimmed)) return true
  return false
}
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findMatchingDelimiter(
  text: string,
  openIndex: number,
  openChar: '{' | '[',
  closeChar: '}' | ']',
): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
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
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findJsoncRootObjectRange(text: string): { start: number; end: number } | null {
  let rootStart = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '{') {
      rootStart = i
      break
    }
  }
  if (rootStart < 0) return null
  const rootEnd = findMatchingDelimiter(text, rootStart, '{', '}')
  if (rootEnd <= rootStart) return null
  return { start: rootStart, end: rootEnd + 1 }
}

function extractTopLevelObjectsInArray(
  text: string,
  arrStart: number,
  arrEnd: number,
): Array<{ start: number; end: number }> {
  const objects: Array<{ start: number; end: number }> = []
  let i = arrStart + 1
  let inString = false
  let escaped = false
  while (i < arrEnd - 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < arrEnd && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < arrEnd && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '"') {
      inString = true
      i++
      continue
    }
    if (ch === '{') {
      const end = findMatchingDelimiter(text, i, '{', '}')
      if (end > i && end < arrEnd) {
        objects.push({ start: i, end: end + 1 })
        i = end + 1
        continue
      }
    }
    i++
  }
  return objects
}

export function patchWranglerD1DatabaseId(
  raw: string,
  configPath: string,
  opts: {
    env: string
    binding: string
    databaseName: string
    hasExplicitEnvBlock: boolean
    newId: string
  },
): { content: string; patched: boolean } {
  if (configPath.endsWith('.toml')) {
    const headerPattern = opts.hasExplicitEnvBlock
      ? `\\[\\[env\\.${escapeRegex(opts.env)}\\.d1_databases\\]\\]`
      : `\\[\\[d1_databases\\]\\]`
    const sectionRe = new RegExp(
      `(${headerPattern}[\\s\\S]*?)(?=\\r?\\n\\s*\\[|(?![\\s\\S]))`,
      'g',
    )
    let patched = false
    const updated = raw.replace(sectionRe, (section) => {
      if (patched) return section
      const nameMatches = new RegExp(
        `^\\s*database_name\\s*=\\s*['"]${escapeRegex(opts.databaseName)}['"]`,
        'm',
      ).test(section)
      const bindingMatches = new RegExp(
        `^\\s*binding\\s*=\\s*['"]${escapeRegex(opts.binding)}['"]`,
        'm',
      ).test(section)
      if (!nameMatches && !bindingMatches) return section
      patched = true
      if (/^\s*database_id\s*=\s*['"][^'"]*['"]/m.test(section)) {
        return section.replace(
          /^(\s*database_id\s*=\s*)['"][^'"]*['"]/m,
          `$1"${opts.newId}"`,
        )
      }
      const trimmedEnd = section.replace(/\s*$/, '')
      return `${trimmedEnd}\ndatabase_id = "${opts.newId}"\n`
    })
    return { content: updated, patched }
  }

  const rootRange = findJsoncRootObjectRange(raw)
  if (!rootRange) return { content: raw, patched: false }

  let scopeStart = rootRange.start
  let scopeEnd = rootRange.end
  if (opts.hasExplicitEnvBlock) {
    const envBlock = findDirectJsoncPropertyBlock(raw, rootRange.start, rootRange.end, 'env', '{')
    if (!envBlock) return { content: raw, patched: false }
    const targetEnvBlock = findDirectJsoncPropertyBlock(raw, envBlock.start, envBlock.end, opts.env, '{')
    if (!targetEnvBlock) return { content: raw, patched: false }
    scopeStart = targetEnvBlock.start
    scopeEnd = targetEnvBlock.end
  }

  const d1Array = findDirectJsoncPropertyBlock(raw, scopeStart, scopeEnd, 'd1_databases', '[')
  if (!d1Array) return { content: raw, patched: false }

  const objects = extractTopLevelObjectsInArray(raw, d1Array.start, d1Array.end)
  const nameRe = new RegExp(`"database_name"\\s*:\\s*"${escapeRegex(opts.databaseName)}"`)
  const bindingRe = new RegExp(`"binding"\\s*:\\s*"${escapeRegex(opts.binding)}"`)

  const targetObj =
    objects.find((o) => nameRe.test(raw.slice(o.start, o.end))) ??
    objects.find((o) => bindingRe.test(raw.slice(o.start, o.end)))
  if (!targetObj) return { content: raw, patched: false }

  const objSlice = raw.slice(targetObj.start, targetObj.end)
  let nextSlice: string
  if (/"database_id"\s*:\s*"[^"]*"/.test(objSlice)) {
    nextSlice = objSlice.replace(/"database_id"\s*:\s*"[^"]*"/, `"database_id": "${opts.newId}"`)
  } else {
    const indentMatch = /\n([ \t]+)"[^"]+"\s*:/.exec(objSlice)
    const indent = indentMatch?.[1] ?? '      '
    const closeIdx = objSlice.lastIndexOf('}')
    const beforeClose = objSlice.slice(0, closeIdx).replace(/\s*$/, '')
    const needsComma = !beforeClose.endsWith('{') && !beforeClose.endsWith(',')
    nextSlice = `${beforeClose}${needsComma ? ',' : ''}\n${indent}"database_id": "${opts.newId}"\n${indent.slice(0, Math.max(0, indent.length - 2))}}`
  }

  const nextContent = raw.slice(0, targetObj.start) + nextSlice + raw.slice(targetObj.end)
  return { content: nextContent, patched: nextContent !== raw }
}

export function patchWranglerKvNamespaceId(
  raw: string,
  configPath: string,
  opts: {
    env: string
    binding: string
    hasExplicitEnvBlock: boolean
    newId: string
  },
): { content: string; patched: boolean } {
  if (configPath.endsWith('.toml')) {
    const headerPattern = opts.hasExplicitEnvBlock
      ? `\\[\\[env\\.${escapeRegex(opts.env)}\\.kv_namespaces\\]\\]`
      : `\\[\\[kv_namespaces\\]\\]`
    const sectionRe = new RegExp(
      `(${headerPattern}[\\s\\S]*?)(?=\\r?\\n\\s*\\[|(?![\\s\\S]))`,
      'g',
    )
    let patched = false
    const updated = raw.replace(sectionRe, (section) => {
      if (patched) return section
      const bindingMatches = new RegExp(
        `^\\s*binding\\s*=\\s*['"]${escapeRegex(opts.binding)}['"]`,
        'm',
      ).test(section)
      if (!bindingMatches) return section
      patched = true
      if (/^\s*id\s*=\s*['"][^'"]*['"]/m.test(section)) {
        return section.replace(/^(\s*id\s*=\s*)['"][^'"]*['"]/m, `$1"${opts.newId}"`)
      }
      const trimmedEnd = section.replace(/\s*$/, '')
      return `${trimmedEnd}\nid = "${opts.newId}"\n`
    })
    return { content: updated, patched }
  }

  const rootRange = findJsoncRootObjectRange(raw)
  if (!rootRange) return { content: raw, patched: false }

  let scopeStart = rootRange.start
  let scopeEnd = rootRange.end
  if (opts.hasExplicitEnvBlock) {
    const envBlock = findDirectJsoncPropertyBlock(raw, rootRange.start, rootRange.end, 'env', '{')
    if (!envBlock) return { content: raw, patched: false }
    const targetEnvBlock = findDirectJsoncPropertyBlock(raw, envBlock.start, envBlock.end, opts.env, '{')
    if (!targetEnvBlock) return { content: raw, patched: false }
    scopeStart = targetEnvBlock.start
    scopeEnd = targetEnvBlock.end
  }

  const kvArray = findDirectJsoncPropertyBlock(raw, scopeStart, scopeEnd, 'kv_namespaces', '[')
  if (!kvArray) return { content: raw, patched: false }

  const objects = extractTopLevelObjectsInArray(raw, kvArray.start, kvArray.end)
  const bindingRe = new RegExp(`"binding"\\s*:\\s*"${escapeRegex(opts.binding)}"`)

  const targetObj = objects.find((o) => bindingRe.test(raw.slice(o.start, o.end)))
  if (!targetObj) return { content: raw, patched: false }

  const objSlice = raw.slice(targetObj.start, targetObj.end)
  let nextSlice: string
  if (/"id"\s*:\s*"[^"]*"/.test(objSlice)) {
    nextSlice = objSlice.replace(/"id"\s*:\s*"[^"]*"/, `"id": "${opts.newId}"`)
  } else {
    const indentMatch = /\n([ \t]+)"[^"]+"\s*:/.exec(objSlice)
    const indent = indentMatch?.[1] ?? '      '
    const closeIdx = objSlice.lastIndexOf('}')
    const beforeClose = objSlice.slice(0, closeIdx).replace(/\s*$/, '')
    const needsComma = !beforeClose.endsWith('{') && !beforeClose.endsWith(',')
    nextSlice = `${beforeClose}${needsComma ? ',' : ''}\n${indent}"id": "${opts.newId}"\n${indent.slice(0, Math.max(0, indent.length - 2))}}`
  }

  const nextContent = raw.slice(0, targetObj.start) + nextSlice + raw.slice(targetObj.end)
  return { content: nextContent, patched: nextContent !== raw }
}
