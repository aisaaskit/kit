import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  checkReadOnlyProtectionZone,
  evaluateAutonomyDecision,
  validateSingleVariableScope,
} from '../dist/arbitration.js'
import { DashboardHttpClient, DashboardHttpError } from '../dist/dashboard-http-client.js'
import {
  computeSection82Metrics,
  EvalEngine,
  resolveCurrentSdkVersion,
  runExecutableReplaySuiteInWorktree,
  verifyHumanApprovalToken,
} from '../dist/eval.js'
import { CLOSED_LOOP_WORKFLOWS } from '../dist/workflows.js'

function getFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== null && flags[key] !== '') {
      return flags[key]
    }
  }
  return undefined
}

function resolveApp(flags = {}, ctx = {}) {
  const raw =
    getFlag(flags, 'app', 'project', 'app-id', 'app_id', 'project-id', 'project_id') ??
    ctx.app ??
    undefined
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveUrl(flags = {}, ctx = {}) {
  const raw = flags.url || flags['dashboard-url'] || flags.dashboard_url || ctx.url
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveExplicitToken(flags = {}, ctx = {}) {
  const raw = flags.token || ctx.token
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveDryRun(flags = {}, ctx = {}) {
  return Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
}

function resolveHomeDir() {
  if (process.env.AISAAS_HOME_DIR?.trim()) {
    return process.env.AISAAS_HOME_DIR.trim()
  }
  if (process.env.VITEST) {
    return join(tmpdir(), `aisaas-vitest-home-${process.pid}`)
  }
  return homedir()
}

function resolveEvolutionStateDir(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const explicit =
    getFlag(flags, 'state-dir', 'state_dir') ?? ctx.stateDir ?? process.env.AISAAS_PATROL_STATE_DIR
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    return resolve(cwd, explicit.trim())
  }
  if (existsSync(join(cwd, '.aisaas'))) {
    return join(cwd, '.aisaas', 'state')
  }
  return join(resolveHomeDir(), '.config', 'aisaas', 'state')
}

function resolveLocalLoopsPath(flags = {}, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd()
  const projectDir = ctx.projectDir ?? cwd
  const home = resolveHomeDir()
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loop-logs.jsonl'),
    resolve(cwd, '.aisaas', 'state', 'loops.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loop-logs.jsonl'),
    join(home, '.config', 'aisaas', 'state', 'loops.jsonl'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[3]
}

function parseListFlag(val) {
  if (!val) return []
  if (Array.isArray(val)) return val.map(String).filter(Boolean)
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function tryReadJsonFile(rawPath, cwd) {
  if (!rawPath || typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }
  const abs = resolve(cwd ?? process.cwd(), trimmed)
  if (!existsSync(abs)) return null
  const text = readFileSync(abs, 'utf8').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    return { logs: lines }
  }
}

function extractPathsFromDiff(diffText) {
  if (!diffText || typeof diffText !== 'string') return []
  const paths = new Set()
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(\S+)/.exec(line.trim())
    if (match?.[1] && match[1] !== '/dev/null') {
      paths.add(match[1])
    }
  }
  return [...paths]
}

function resolveAisaasLockTargets(flags = {}, cwd = process.cwd(), ctx = {}) {
  const explicit = getFlag(flags, 'lock-file', 'lock_file')
  const stateLock = join(resolveEvolutionStateDir(flags, ctx), 'aisaas.lock')
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    const absExplicit = resolve(cwd, explicit.trim())
    return {
      primary: absExplicit,
      all: [...new Set([absExplicit, stateLock])],
    }
  }
  const projectLock = join(cwd, 'aisaas.lock')
  if (existsSync(projectLock) || existsSync(join(cwd, '.aisaas'))) {
    return {
      primary: projectLock,
      all: [...new Set([projectLock, stateLock])],
    }
  }
  return {
    primary: stateLock,
    all: [stateLock],
  }
}

function isPlainLockObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

function readAisaasLockDocument(filePath) {
  if (!existsSync(filePath)) {
    return {
      format: 'json',
      doc: {
        schema_version: 1,
        skills: {},
        workflows: {},
        history: [],
      },
    }
  }

  const raw = readFileSync(filePath, 'utf8')
  const trimmed = raw.trim()
  if (!trimmed) {
    return {
      format: 'json',
      doc: {
        schema_version: 1,
        skills: {},
        workflows: {},
        history: [],
      },
    }
  }

  // 1. Try strict JSON first so pure JSON lock files stay JSON
  try {
    const parsedJson = JSON.parse(raw)
    if (!isPlainLockObject(parsedJson)) {
      throw new Error(
        `Corrupted aisaas.lock at ${filePath}: expected a JSON or YAML mapping object`,
      )
    }
    return {
      format: 'json',
      doc: {
        schema_version: Number(parsedJson.schema_version ?? 1),
        ...parsedJson,
        skills: isPlainLockObject(parsedJson.skills) ? { ...parsedJson.skills } : {},
        workflows: isPlainLockObject(parsedJson.workflows) ? { ...parsedJson.workflows } : {},
        history: Array.isArray(parsedJson.history) ? [...parsedJson.history] : [],
      },
    }
  } catch (jsonErr) {
    if (
      jsonErr instanceof Error &&
      jsonErr.message.startsWith('Corrupted aisaas.lock at ')
    ) {
      throw jsonErr
    }
    // Not strict JSON; attempt YAML parse below
  }

  // 2. Try YAML so project-level YAML aisaas.lock files preserve all existing fields & format
  let parsedYaml
  try {
    parsedYaml = parseYaml(raw)
  } catch (yamlErr) {
    throw new Error(
      `Corrupted aisaas.lock at ${filePath}: neither valid JSON nor valid YAML (${yamlErr instanceof Error ? yamlErr.message : String(yamlErr)})`,
    )
  }

  if (!isPlainLockObject(parsedYaml)) {
    throw new Error(
      `Corrupted aisaas.lock at ${filePath}: expected a JSON or YAML mapping object`,
    )
  }

  return {
    format: 'yaml',
    doc: {
      ...parsedYaml,
      skills: isPlainLockObject(parsedYaml.skills) ? { ...parsedYaml.skills } : {},
      workflows: isPlainLockObject(parsedYaml.workflows) ? { ...parsedYaml.workflows } : {},
      history: Array.isArray(parsedYaml.history) ? [...parsedYaml.history] : [],
    },
  }
}

function serializeAisaasLockDocument(doc, format) {
  if (format === 'yaml') {
    return stringifyYaml(doc)
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}

const VALID_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/
const VALID_SHA256_DIGEST_RE = /^sha256:[a-f0-9]{16,64}$/i

function writePromotedAisaasLock(entry, flags = {}, cwd = process.cwd(), ctx = {}) {
  const targets = resolveAisaasLockTargets(flags, cwd, ctx)
  const targetSkill = entry.target_skill ? String(entry.target_skill) : null
  const targetWorkflow = entry.target_workflow ? String(entry.target_workflow) : null
  const lockKey = targetSkill ?? targetWorkflow ?? String(entry.proposal_id)
  const bucket = targetSkill ? 'skills' : 'workflows'

  const loadedTargets = targets.all.map((filePath) => ({
    filePath,
    ...readAisaasLockDocument(filePath),
  }))

  let primaryVersion = null
  let primaryDigest = null

  for (const { filePath, format, doc } of loadedTargets) {
    const prevRecord = doc[bucket]?.[lockKey] ?? null
    const nextVersion =
      entry.version ??
      (prevRecord?.version ? `${prevRecord.version}+${entry.promotion_id}` : `1.0.0+${entry.promotion_id}`)
    const digest = `sha256:${createHash('sha256')
      .update(`${entry.proposal_id}:${entry.promotion_id}:${entry.approval_token_digest}`)
      .digest('hex')
      .slice(0, 24)}`

    if (filePath === targets.primary) {
      primaryVersion = nextVersion
      primaryDigest = digest
    }

    doc[bucket][lockKey] = {
      version: nextVersion,
      digest,
      proposal_id: entry.proposal_id,
      promotion_id: entry.promotion_id,
      previous_version: prevRecord?.version ?? null,
      previous_digest: prevRecord?.digest ?? null,
      approval_token_digest: entry.approval_token_digest,
      env: entry.env,
      locked_at: entry.occurred_at,
    }
    doc.updated_at = entry.occurred_at
    doc.history = [
      ...doc.history.slice(-99),
      {
        action: 'promote',
        target_bucket: bucket,
        target_id: lockKey,
        version: nextVersion,
        digest,
        proposal_id: entry.proposal_id,
        promotion_id: entry.promotion_id,
        occurred_at: entry.occurred_at,
      },
    ]
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, serializeAisaasLockDocument(doc, format), 'utf8')
  }

  return {
    lockFile: targets.primary,
    version: primaryVersion,
    digest: primaryDigest,
  }
}

function inspectRollbackHistory(workflow, toVersion, localProposals, lockEntries, flags = {}, cwd = process.cwd(), ctx = {}) {
  const targets = resolveAisaasLockTargets(flags, cwd, ctx)
  const targetId = String(workflow)
  const isKnownWf = Boolean(CLOSED_LOOP_WORKFLOWS[targetId])

  let currentLockRecord = null
  let foundDigest = null
  let foundSource = null

  for (const filePath of targets.all) {
    if (!existsSync(filePath)) continue
    const { doc } = readAisaasLockDocument(filePath)
    const bucket = doc.skills?.[targetId]
      ? 'skills'
      : doc.workflows?.[targetId] || isKnownWf
        ? 'workflows'
        : 'skills'
    const current = doc[bucket]?.[targetId] ?? null
    if (current && !currentLockRecord) {
      currentLockRecord = current
    }
    if (!foundDigest && current) {
      if (
        String(current.version ?? '') === toVersion &&
        typeof current.digest === 'string' &&
        VALID_SHA256_DIGEST_RE.test(current.digest)
      ) {
        foundDigest = current.digest
        foundSource = 'aisaas_lock_current'
      } else if (
        String(current.previous_version ?? '') === toVersion &&
        typeof current.previous_digest === 'string' &&
        VALID_SHA256_DIGEST_RE.test(current.previous_digest)
      ) {
        foundDigest = current.previous_digest
        foundSource = 'aisaas_lock_previous'
      }
    }
    if (!foundDigest && Array.isArray(doc.history)) {
      for (let i = doc.history.length - 1; i >= 0; i -= 1) {
        const h = doc.history[i]
        if (!h || String(h.target_id ?? '') !== targetId) continue
        const histVer = String(h.version ?? h.to_version ?? '')
        if (
          histVer === toVersion &&
          typeof h.digest === 'string' &&
          VALID_SHA256_DIGEST_RE.test(h.digest)
        ) {
          foundDigest = h.digest
          foundSource = 'aisaas_lock_history'
          break
        }
      }
    }
  }

  if (!foundDigest && Array.isArray(lockEntries)) {
    for (let i = lockEntries.length - 1; i >= 0; i -= 1) {
      const e = lockEntries[i]
      if (!e) continue
      const matchesTarget =
        e.target_workflow === targetId || e.target_skill === targetId || e.workflow === targetId
      if (!matchesTarget) continue
      const entryVer = String(e.promoted_version ?? e.version ?? e.to_version ?? '')
      const entryDigest = e.promoted_digest ?? e.digest
      if (
        entryVer === toVersion &&
        typeof entryDigest === 'string' &&
        VALID_SHA256_DIGEST_RE.test(entryDigest)
      ) {
        foundDigest = entryDigest
        foundSource = 'evolution_locks_history'
        break
      }
    }
  }

  if (!foundDigest && Array.isArray(localProposals)) {
    for (let i = localProposals.length - 1; i >= 0; i -= 1) {
      const p = localProposals[i]
      if (!p) continue
      const matchesTarget =
        p.target_workflow === targetId || p.target_skill === targetId || p.target_id === targetId
      if (!matchesTarget) continue
      const pVer = String(p.promoted_version ?? p.candidate_version ?? p.version ?? '')
      const pDigest = p.promoted_digest ?? p.digest
      if (
        pVer === toVersion &&
        typeof pDigest === 'string' &&
        VALID_SHA256_DIGEST_RE.test(pDigest)
      ) {
        foundDigest = pDigest
        foundSource = 'evolution_proposals_history'
        break
      }
    }
  }

  return {
    currentLockRecord,
    digest: foundDigest,
    source: foundSource,
  }
}

function revertAisaasLockVersion(entry, flags = {}, cwd = process.cwd(), ctx = {}) {
  const targets = resolveAisaasLockTargets(flags, cwd, ctx)
  const targetId = String(entry.workflow)
  const isKnownWf = Boolean(CLOSED_LOOP_WORKFLOWS[targetId])
  if (!entry.digest || !VALID_SHA256_DIGEST_RE.test(String(entry.digest))) {
    throw new Error(
      `Refusing to write rollback lock for '${targetId}' without a verifiable sha256 digest`,
    )
  }

  const loadedTargets = targets.all.map((filePath) => ({
    filePath,
    ...readAisaasLockDocument(filePath),
  }))

  for (const { filePath, format, doc } of loadedTargets) {
    const bucket = doc.skills?.[targetId]
      ? 'skills'
      : doc.workflows?.[targetId] || isKnownWf
        ? 'workflows'
        : 'skills'
    const prevRecord = doc[bucket]?.[targetId] ?? null
    doc[bucket][targetId] = {
      version: entry.to_version,
      digest: String(entry.digest),
      rolled_back_from: prevRecord?.version ?? null,
      rolled_back_from_digest: prevRecord?.digest ?? null,
      rollback_id: entry.rollback_id,
      reason: entry.reason,
      env: entry.env,
      locked_at: entry.occurred_at,
    }
    doc.updated_at = entry.occurred_at
    doc.history = [
      ...doc.history.slice(-99),
      {
        action: 'rollback',
        target_bucket: bucket,
        target_id: targetId,
        version: entry.to_version,
        to_version: entry.to_version,
        digest: String(entry.digest),
        rollback_id: entry.rollback_id,
        reason: entry.reason,
        occurred_at: entry.occurred_at,
      },
    ]
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, serializeAisaasLockDocument(doc, format), 'utf8')
  }

  return targets.primary
}

function resolveConsoleEnv(flags = {}, ctx = {}, fallbackEnv) {
  const raw =
    getFlag(flags, 'console-env', 'console_env') ??
    ctx.consoleEnv ??
    ctx.console_env ??
    fallbackEnv ??
    getFlag(flags, 'env') ??
    ctx.env
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveAllowInsecureHttp(flags = {}, ctx = {}) {
  const raw =
    flags['allow-insecure-http'] ??
    flags.allow_insecure_http ??
    ctx.allowInsecureHttp ??
    ctx.allow_insecure_http
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  return String(raw).trim().toLowerCase() === 'true' || String(raw).trim() === '1'
}

function getClient(flags = {}, ctx = {}, targetEnv) {
  const workspaceId = getFlag(flags, 'workspace') ?? ctx.workspace ?? ctx.workspaceId
  const contextName = getFlag(flags, 'context') ?? ctx.context ?? ctx.contextName
  const allowInsecureHttp = resolveAllowInsecureHttp(flags, ctx)
  const isolatedEnv =
    process.env.VITEST && !process.env.AISAAS_HOME_DIR && !process.env.AISAAS_CONFIG_DIR
      ? { ...process.env, AISAAS_HOME_DIR: resolveHomeDir() }
      : undefined
  return new DashboardHttpClient({
    baseUrl: resolveUrl(flags, ctx),
    token: resolveExplicitToken(flags, ctx),
    ...(workspaceId ? { workspaceId: String(workspaceId).trim() } : {}),
    ...(contextName ? { contextName: String(contextName).trim() } : {}),
    ...(allowInsecureHttp !== undefined ? { allowInsecureHttp } : {}),
    ...(isolatedEnv ? { env: isolatedEnv } : {}),
    envFilePath: flags['env-file'] || flags.env_file,
    targetEnv: resolveConsoleEnv(flags, ctx, targetEnv),
  })
}

function tryGetClient(flags = {}, ctx = {}, targetEnv) {
  try {
    return getClient(flags, ctx, targetEnv)
  } catch (err) {
    if (err instanceof DashboardHttpError && err.code === 'INVALID_CONFIG') {
      return null
    }
    throw err
  }
}

async function fetchDashboardLoopLogs(flags = {}, query = {}, ctx = {}) {
  const client = getClient(flags, ctx, query.env)
  const params = new URLSearchParams()
  if (query.project_id) params.set('project_id', String(query.project_id))
  if (query.run_id) params.set('run_id', String(query.run_id))
  if (query.workflow_id) params.set('workflow_id', String(query.workflow_id))
  if (query.env && query.env !== 'local') params.set('env', String(query.env))
  params.set('limit', String(query.limit ?? 200))

  const path = `/v1/control/loop-logs?${params.toString()}`
  const body = await client.requestJson('GET', path)
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.logs)) return body.logs
  if (Array.isArray(body?.items)) return body.items
  if (Array.isArray(body?.data)) return body.data
  return []
}

async function fetchControlEvolutionProposals(flags = {}, query = {}, ctx = {}) {
  const client = getClient(flags, ctx, query.env)
  const params = new URLSearchParams()
  if (query.status) params.set('status', String(query.status))
  if (query.env && query.env !== 'local') params.set('env', String(query.env))
  if (query.project_id) params.set('project_id', String(query.project_id))
  if (query.workflow_id) params.set('workflow_id', String(query.workflow_id))
  if (query.limit) params.set('limit', String(query.limit))

  const qs = params.toString() ? `?${params.toString()}` : ''
  const path = `/v1/control/evolution/proposals${qs}`
  const body = await client.requestJson('GET', path)
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.proposals)) return body.proposals
  if (Array.isArray(body?.items)) return body.items
  if (Array.isArray(body?.data)) return body.data
  return []
}

function readLocalEvolutionProposals(flags = {}, cwd = process.cwd(), ctx = {}) {
  const explicitFile = getFlag(flags, 'file')
  const stateDir = resolveEvolutionStateDir(flags, ctx)
  const candidates = explicitFile
    ? [resolve(cwd, String(explicitFile))]
    : [
        join(stateDir, 'evolution-proposals.json'),
        resolve(cwd, '.aisaas', 'state', 'evolution-proposals.json'),
        join(resolveHomeDir(), '.config', 'aisaas', 'state', 'evolution-proposals.json'),
      ]

  const filePath = candidates.find((c) => existsSync(c)) ?? candidates[0]
  if (!existsSync(filePath)) {
    return { file: filePath, proposals: [] }
  }
  const loaded = tryReadJsonFile(filePath, cwd)
  const proposals = Array.isArray(loaded)
    ? loaded
    : Array.isArray(loaded?.proposals)
      ? loaded.proposals
      : Array.isArray(loaded?.items)
        ? loaded.items
        : Array.isArray(loaded?.logs)
          ? loaded.logs
          : []
  return { file: filePath, proposals }
}

function writeLocalEvolutionProposals(proposals, flags = {}, ctx = {}) {
  const stateDir = resolveEvolutionStateDir(flags, ctx)
  mkdirSync(stateDir, { recursive: true })
  const filePath = join(stateDir, 'evolution-proposals.json')
  writeFileSync(filePath, JSON.stringify(proposals, null, 2), 'utf8')
  return filePath
}

function upsertLocalProposals(newProposals, flags = {}, cwd = process.cwd(), ctx = {}) {
  const stateDir = resolveEvolutionStateDir(flags, ctx)
  const filePath = join(stateDir, 'evolution-proposals.json')
  let existing = []
  if (existsSync(filePath)) {
    const loaded = tryReadJsonFile(filePath, cwd)
    existing = Array.isArray(loaded)
      ? loaded
      : Array.isArray(loaded?.proposals)
        ? loaded.proposals
        : []
  }
  const byId = new Map(existing.map((p) => [String(p.proposal_id), p]))
  for (const p of newProposals) {
    byId.set(String(p.proposal_id), { ...(byId.get(String(p.proposal_id)) ?? {}), ...p })
  }
  return writeLocalEvolutionProposals([...byId.values()], flags, ctx)
}

function readEvolutionLocks(flags = {}, ctx = {}) {
  const filePath = join(resolveEvolutionStateDir(flags, ctx), 'evolution-locks.json')
  if (!existsSync(filePath)) return { file: filePath, entries: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return {
      file: filePath,
      entries: Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [],
    }
  } catch {
    return { file: filePath, entries: [] }
  }
}

function appendEvolutionLockEntry(entry, flags = {}, ctx = {}) {
  const { file, entries } = readEvolutionLocks(flags, ctx)
  mkdirSync(dirname(file), { recursive: true })
  entries.push(entry)
  writeFileSync(file, JSON.stringify({ entries }, null, 2), 'utf8')
  return file
}

function readConsumedApprovalTokens(flags = {}, ctx = {}) {
  const filePath = join(resolveEvolutionStateDir(flags, ctx), 'consumed-approval-tokens.json')
  if (!existsSync(filePath)) return { file: filePath, tokens: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return {
      file: filePath,
      tokens: Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tokens) ? parsed.tokens : [],
    }
  } catch {
    return { file: filePath, tokens: [] }
  }
}

function isApprovalTokenConsumed({ tokenDigest, fullTokenDigest }, flags = {}, cwd = process.cwd(), ctx = {}) {
  const { tokens } = readConsumedApprovalTokens(flags, ctx)
  if (
    tokens.some(
      (t) =>
        t &&
        (t.digest === fullTokenDigest ||
          t.short_digest === tokenDigest ||
          t.approval_token_digest === tokenDigest),
    )
  ) {
    return true
  }
  const { entries } = readEvolutionLocks(flags, ctx)
  if (
    entries.some(
      (e) =>
        e &&
        (e.approval_token_full_digest === fullTokenDigest ||
          e.approval_token_digest === tokenDigest),
    )
  ) {
    return true
  }
  const { proposals } = readLocalEvolutionProposals({ ...flags, file: undefined }, cwd, ctx)
  if (
    proposals.some(
      (p) =>
        p &&
        (p.approval_token_full_digest === fullTokenDigest ||
          p.approval_token_digest === tokenDigest),
    )
  ) {
    return true
  }
  return false
}

function recordConsumedApprovalToken(record, flags = {}, ctx = {}) {
  const { file, tokens } = readConsumedApprovalTokens(flags, ctx)
  mkdirSync(dirname(file), { recursive: true })
  tokens.push(record)
  writeFileSync(file, JSON.stringify({ tokens }, null, 2), 'utf8')
  return file
}

const TERMINAL_PROPOSAL_STATUSES = new Set(['rolled_back', 'promoted', 'rejected', 'archived'])

function resolveLinkedAppDir(app) {
  if (!app || typeof app !== 'string') return null
  const appsFile = join(resolveHomeDir(), '.config', 'aisaas', 'apps.json')
  if (!existsSync(appsFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(appsFile, 'utf8'))
    const entry = parsed?.apps?.[app]
    if (entry && typeof entry.local_dir === 'string' && entry.local_dir.trim()) {
      return resolve(entry.local_dir.trim())
    }
  } catch {
    // ignore malformed apps.json
  }
  return null
}

function findSavedProposalById(proposalId, flags = {}, cwd = process.cwd(), ctx = {}) {
  if (!proposalId) return null
  const wanted = String(proposalId).trim()
  const stateDir = resolveEvolutionStateDir(flags, ctx)
  const appDir = resolveLinkedAppDir(resolveApp(flags, ctx))
  const candidates = [
    join(stateDir, 'evolution-proposals.json'),
    ...(ctx.projectDir ? [join(ctx.projectDir, '.aisaas', 'state', 'evolution-proposals.json')] : []),
    resolve(cwd, '.aisaas', 'state', 'evolution-proposals.json'),
    ...(appDir ? [join(appDir, '.aisaas', 'state', 'evolution-proposals.json')] : []),
    join(resolveHomeDir(), '.config', 'aisaas', 'state', 'evolution-proposals.json'),
  ]
  for (const filePath of new Set(candidates.map((p) => resolve(p)))) {
    if (!existsSync(filePath)) continue
    const loaded = tryReadJsonFile(filePath, cwd)
    const proposals = Array.isArray(loaded)
      ? loaded
      : Array.isArray(loaded?.proposals)
        ? loaded.proposals
        : Array.isArray(loaded?.items)
          ? loaded.items
          : Array.isArray(loaded?.logs)
            ? loaded.logs
            : []
    const hit = proposals.find((p) => p && String(p.proposal_id ?? p.id ?? '') === wanted)
    if (hit) return hit
  }
  return null
}

function loadSavedEvalSnapshot(refStr, flags = {}, cwd = process.cwd(), ctx = {}) {
  if (!refStr || typeof refStr !== 'string') return null
  const direct = tryReadJsonFile(refStr, cwd)
  if (direct) return direct
  const trimmed = refStr.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) return null
  const stateDirs = [resolveEvolutionStateDir(flags, ctx)]
  if (ctx.projectDir && existsSync(join(ctx.projectDir, '.aisaas'))) {
    stateDirs.push(join(ctx.projectDir, '.aisaas', 'state'))
  }
  if (existsSync(join(cwd, '.aisaas'))) {
    stateDirs.push(join(cwd, '.aisaas', 'state'))
  }
  const appDir = resolveLinkedAppDir(resolveApp(flags, ctx))
  if (appDir && existsSync(join(appDir, '.aisaas'))) {
    stateDirs.push(join(appDir, '.aisaas', 'state'))
  }
  if (process.env.AISAAS_PATROL_STATE_DIR?.trim()) {
    stateDirs.push(resolve(cwd, process.env.AISAAS_PATROL_STATE_DIR.trim()))
  }
  stateDirs.push(join(resolveHomeDir(), '.config', 'aisaas', 'state'))

  for (const stateDir of new Set(stateDirs.map((d) => resolve(d)))) {
    for (const subdir of ['evals', 'evaluations']) {
      const p = join(stateDir, subdir, `${trimmed}.json`)
      if (existsSync(p)) {
        try {
          return JSON.parse(readFileSync(p, 'utf8'))
        } catch {
          // skip
        }
      }
    }
  }
  return null
}

function matchesProposalStatus(proposalStatus, filterStatus) {
  if (!filterStatus) return true
  const actual = String(proposalStatus ?? '').trim()
  const wanted = String(filterStatus).trim()
  if (wanted === 'pending') {
    return actual === 'pending' || actual === 'proposed' || actual === 'awaiting_approval'
  }
  return actual === wanted
}

function filterProposals(proposals, { status, workflow, app, limit }) {
  let list = proposals.filter((p) => {
    if (!p || typeof p !== 'object') return false
    if (status && !matchesProposalStatus(p.status, status)) return false
    if (workflow) {
      const wf = p.target_workflow ?? p.workflow_id ?? p.workflow ?? p.target_id
      if (!wf || String(wf) !== String(workflow)) return false
    }
    if (app) {
      const pApp = p.app ?? p.app_id ?? p.project_id ?? p.project
      if (!pApp || String(pApp) !== String(app)) return false
    }
    return true
  })
  if (Number.isFinite(limit) && limit > 0) {
    list = list.slice(0, Math.trunc(limit))
  }
  return list
}

function coerceSnapshot(raw, fallbackRef, suiteId, ctx = {}) {
  if (!raw) return null
  if (raw.metrics && raw.suite_id && raw.base_commit) {
    return raw.sample_count <= 0 && raw.coverage_ratio !== 0
      ? { ...raw, coverage_ratio: 0 }
      : raw
  }
  if (raw.snapshot && raw.snapshot.metrics) {
    return raw.snapshot.sample_count <= 0 && raw.snapshot.coverage_ratio !== 0
      ? { ...raw.snapshot, coverage_ratio: 0 }
      : raw.snapshot
  }
  if (raw.seeded_defects || raw.total_required_executed_steps !== undefined) {
    const metrics = computeSection82Metrics(raw)
    const sampleCount = Number(raw.sample_count ?? raw.total_required_executed_steps ?? 0)
    const cliVersion =
      ctx.cliVersion ?? ctx.cli_version ?? ctx.sdkVersion ?? ctx.sdk_version ?? undefined
    return {
      version_ref: String(raw.version_ref ?? fallbackRef),
      suite_id: String(raw.suite_id ?? suiteId),
      base_commit: String(raw.base_commit ?? 'HEAD'),
      sdk_version: resolveCurrentSdkVersion({
        explicit: raw.sdk_version ? String(raw.sdk_version) : null,
        cliVersion: cliVersion ? String(cliVersion) : null,
        cwd: ctx.cwd ?? process.cwd(),
      }),
      scoring_rule_version: String(raw.scoring_rule_version ?? '1.0'),
      sample_count: sampleCount,
      coverage_ratio: sampleCount <= 0 ? 0 : Number(raw.coverage_ratio ?? 1),
      p0_missed_count: Number(raw.p0_missed_count ?? 0),
      budget_exceeded: Boolean(raw.budget_exceeded ?? false),
      metrics,
    }
  }
  return null
}

export async function execute(commandId, ctx = {}) {
  const flags = ctx.flags ?? {}
  const cwd = ctx.cwd ?? process.cwd()
  const evalEngine = new EvalEngine()

  switch (commandId) {
    case 'ops.patrol.evolve.list': {
      const status = getFlag(flags, 'status')
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined
      const app = resolveApp(flags, ctx)
      const workflow = getFlag(flags, 'workflow')
      const rawLimit = Number(getFlag(flags, 'limit') ?? 50)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 50
      const explicitFile = getFlag(flags, 'file')
      const hasDashboardOverride = Boolean(resolveUrl(flags, ctx))

      if (!explicitFile && env !== 'local') {
        if (env === 'sandbox' || env === 'production' || hasDashboardOverride) {
          const remoteProposals = await fetchControlEvolutionProposals(
            flags,
            {
              status,
              env,
              project_id: app,
              workflow_id: workflow,
              limit,
            },
            ctx,
          )
          const proposals = filterProposals(remoteProposals, { status, workflow, app, limit })
          return {
            command_id: commandId,
            source: 'control_plane',
            env: env ?? 'sandbox',
            status: status ? String(status) : null,
            count: proposals.length,
            proposals,
          }
        }
        try {
          const remoteProposals = await fetchControlEvolutionProposals(
            flags,
            {
              status,
              project_id: app,
              workflow_id: workflow,
              limit,
            },
            ctx,
          )
          const proposals = filterProposals(remoteProposals, { status, workflow, app, limit })
          return {
            command_id: commandId,
            source: 'control_plane',
            env: 'sandbox',
            status: status ? String(status) : null,
            count: proposals.length,
            proposals,
          }
        } catch (err) {
          if (!(err instanceof DashboardHttpError && err.code === 'INVALID_CONFIG')) {
            throw err
          }
        }
      }

      const local = readLocalEvolutionProposals(flags, cwd, ctx)
      const proposals = filterProposals(local.proposals, { status, workflow, app, limit })
      return {
        command_id: commandId,
        source: 'local_store',
        file: local.file,
        env: env ?? 'local',
        status: status ? String(status) : null,
        count: proposals.length,
        proposals,
      }
    }

    case 'ops.patrol.evolve.propose': {
      const workflow = String(getFlag(flags, 'workflow') ?? 'aisaaskit-loop-qa')
      const run = getFlag(flags, 'run', 'run-id', 'run_id')
      const skill = getFlag(flags, 'skill', 'skill-id', 'skill_id')
      const app = resolveApp(flags, ctx)
      const env = String(getFlag(flags, 'env') ?? 'sandbox').trim()
      const dryRun = resolveDryRun(flags, ctx)
      const createTickets = Boolean(flags['create-tickets'] || flags.create_tickets)
      const logsFile = getFlag(flags, 'file', 'logs', 'fixture')
      const touchedOverride = parseListFlag(getFlag(flags, 'touched-paths', 'touched_paths'))

      if (touchedOverride.length > 0) {
        const zone = checkReadOnlyProtectionZone(touchedOverride)
        if (!zone.allowed) {
          return {
            command_id: commandId,
            workflow,
            run: run ?? null,
            skill: skill ? String(skill) : null,
            proposal_id: null,
            rejected_by_protection_zone: true,
            blocked: true,
            requires_a4_approval: true,
            violations: zone.violations,
            proposals: [],
            sdk_bug_routes: [],
            ignored_user_input_errors: [],
          }
        }
        const singleVar = validateSingleVariableScope(touchedOverride)
        if (!singleVar.allowed) {
          return {
            command_id: commandId,
            workflow,
            run: run ?? null,
            skill: skill ? String(skill) : null,
            proposal_id: null,
            rejected_by_single_variable_gate: true,
            blocked: true,
            requires_a4_approval: true,
            reasons: [singleVar.reason],
            proposals: [],
            sdk_bug_routes: [],
            ignored_user_input_errors: [],
          }
        }
      }

      let source = 'none'
      let logs = []
      if (logsFile) {
        const loaded = tryReadJsonFile(String(logsFile), cwd)
        if (!loaded) {
          throw new Error(`LoopLog file not found or invalid JSON: ${logsFile}`)
        }
        source = 'fixture'
        logs = Array.isArray(loaded) ? loaded : Array.isArray(loaded.logs) ? loaded.logs : []
      } else if (env === 'local' && !resolveUrl(flags, ctx)) {
        const localFile = resolveLocalLoopsPath(flags, ctx)
        const loaded = tryReadJsonFile(localFile, cwd)
        source = 'local_loop_logs'
        const allLocal = Array.isArray(loaded) ? loaded : Array.isArray(loaded?.logs) ? loaded.logs : []
        logs = allLocal.filter((l) => {
          if (app && l.project_id && String(l.project_id) !== String(app)) return false
          if (run && String(l.run_id ?? '') !== String(run)) return false
          return true
        })
      } else if (app || run || resolveUrl(flags, ctx) || env === 'sandbox' || env === 'production') {
        source = 'dashboard_loop_logs'
        const fetched = await fetchDashboardLoopLogs(
          flags,
          {
            project_id: app,
            run_id: run,
            workflow_id: flags.workflow ? workflow : undefined,
            env,
            limit: getFlag(flags, 'limit') ?? 200,
          },
          ctx,
        )
        logs = fetched.filter((l) => {
          if (run && String(l.run_id ?? '') !== String(run)) return false
          if (app && l.project_id && String(l.project_id) !== String(app)) return false
          return true
        })
      }

      const routingEnv = env === 'production' || env === 'local' ? env : 'sandbox'
      const routing = evalEngine.analyzeLoopLogsForRouting(logs, routingEnv)
      const nowIso = new Date().toISOString()
      const proposals = routing.evolution_proposals
        .filter((p) => !flags.workflow || p.target_workflow === workflow)
        .filter(
          (p) =>
            !skill ||
            (p.failure_category === 'skill_gap' &&
              (!p.target_skill || p.target_skill === String(skill))),
        )
        .map((p) => {
          const resolvedSkill =
            skill && p.failure_category === 'skill_gap' && !p.target_skill
              ? String(skill)
              : p.target_skill
          const paths =
            touchedOverride.length > 0
              ? touchedOverride
              : resolvedSkill && p.failure_category === 'skill_gap'
                ? [`skills/${resolvedSkill}/SKILL.md`]
                : p.touched_paths
          const zone = checkReadOnlyProtectionZone(paths)
          return {
            ...p,
            ...(resolvedSkill ? { target_skill: resolvedSkill } : {}),
            touched_paths: paths,
            rejected_by_protection_zone: !zone.allowed,
            status: 'pending',
            project_id: app ?? logs[0]?.project_id ?? '_platform',
            env,
            created_at: nowIso,
          }
        })

      let persistedFile = null
      let remoteSynced = false
      if (!dryRun && proposals.length > 0) {
        persistedFile = upsertLocalProposals(proposals, flags, cwd, ctx)
        const client = env !== 'local' ? tryGetClient(flags, ctx, env) : null
        if (client) {
          try {
            let syncedAny = false
            for (const p of proposals) {
              if (p.rejected_by_protection_zone) continue
              await client.requestJson('POST', '/v1/control/evolution/proposals', {
                proposal_id: p.proposal_id,
                project_id: p.project_id,
                env: env === 'production' ? 'production' : 'sandbox',
                loop_id: 'L4_meta_evolve',
                target_type: p.failure_category === 'skill_gap' ? 'skill' : 'routing',
                target_id: p.target_skill ?? p.target_workflow,
                title: p.single_variable_change,
                rationale: p.single_variable_change,
                source_log_ids: p.source_log_ids,
                status: 'awaiting_approval',
              })
              syncedAny = true
            }
            remoteSynced = syncedAny
          } catch {
            remoteSynced = false
            // Best-effort Control Plane sync
          }
        }
      }

      let sdkBugRoutes = routing.sdk_bug_routes.map((route) => ({ ...route }))
      if (createTickets && !dryRun && env !== 'local' && sdkBugRoutes.length > 0) {
        let client = null
        let clientInitError = null
        try {
          client = getClient(flags, ctx, env)
        } catch (err) {
          clientInitError = err instanceof Error ? err.message : String(err)
        }
        if (client) {
          const updatedRoutes = []
          for (const route of sdkBugRoutes) {
            try {
              const created = await client.createTicket({
                type: 'sdk_bug',
                project_id: route.affected_projects[0] ?? app ?? '_platform',
                env: env === 'production' ? 'production' : 'sandbox',
                title: `[L2 SDK] ${route.failure_code} (${route.reason})`,
                description: `Auto-proposed from ${route.source_log_ids.length} LoopLog(s): ${route.source_log_ids.join(', ')} (proposal_ref=${route.proposal_ref})`,
                priority: route.reason === 'multi_site_recurring_defect' ? 'P1' : 'P2',
                symptoms: [route.failure_code],
              })
              updatedRoutes.push({
                ...route,
                ticket_id: created.ticket_id,
                ticket_created: true,
                status: 'ticket_created',
              })
            } catch (err) {
              updatedRoutes.push({
                ...route,
                ticket_id: null,
                ticket_created: false,
                status: 'proposed_ticket_draft',
                ticket_create_error: err instanceof Error ? err.message : String(err),
              })
            }
          }
          sdkBugRoutes = updatedRoutes
        } else if (clientInitError) {
          sdkBugRoutes = sdkBugRoutes.map((route) => ({
            ...route,
            ticket_id: null,
            ticket_created: false,
            status: 'proposed_ticket_draft',
            ticket_create_error: clientInitError,
          }))
        }
      }

      return {
        command_id: commandId,
        workflow,
        run: run ?? null,
        skill: skill ? String(skill) : null,
        app: app ?? null,
        source,
        dry_run: dryRun,
        analyzed_logs: logs.length,
        proposal_id: proposals[0]?.proposal_id ?? null,
        remote_synced: remoteSynced,
        ...(persistedFile ? { store_file: persistedFile } : {}),
        proposals,
        sdk_bug_routes: sdkBugRoutes,
        ignored_user_input_errors: routing.ignored_user_input_errors,
        requires_a4_approval: true,
      }
    }

    case 'ops.patrol.evolve.test': {
      const rawProposalFlag = getFlag(flags, 'id', 'proposal') ?? ctx.positionals?.[0]
      const proposalFlag =
        typeof rawProposalFlag === 'string' ? rawProposalFlag.trim() : ''
      const suite = String(getFlag(flags, 'suite') ?? 'patrol-gates')
      const fileFlag = getFlag(flags, 'file', 'fixture')
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined

      if (!proposalFlag && !fileFlag) {
        throw new Error(
          'ops.patrol.evolve.test requires --id <proposal-id> (or positional <proposal-id>) or --file <path>',
        )
      }

      let proposalDoc =
        (fileFlag ? tryReadJsonFile(String(fileFlag), cwd) : null) ??
        (proposalFlag ? tryReadJsonFile(proposalFlag, cwd) : null) ??
        findSavedProposalById(proposalFlag, flags, cwd, ctx)

      if (proposalFlag && env !== 'local' && Boolean(tryGetClient(flags, ctx, env))) {
        try {
          const remoteList = await fetchControlEvolutionProposals(flags, { env, limit: 200 }, ctx)
          const remoteDoc =
            remoteList.find((p) => String(p?.proposal_id ?? p?.id ?? '') === proposalFlag) ?? null
          if (remoteDoc) {
            if (!proposalDoc) {
              proposalDoc = remoteDoc
            } else {
              const localStatus =
                typeof proposalDoc.status === 'string' ? proposalDoc.status.trim() : ''
              const remoteStatus =
                typeof remoteDoc.status === 'string' ? remoteDoc.status.trim() : ''
              proposalDoc = {
                ...remoteDoc,
                ...proposalDoc,
                ...(TERMINAL_PROPOSAL_STATUSES.has(remoteStatus) || !localStatus
                  ? { status: remoteStatus || localStatus }
                  : {}),
              }
            }
          }
        } catch {
          // fall back to local/empty proposal doc when testing ad-hoc proposal IDs or offline
        }
      }
      proposalDoc = proposalDoc ?? {}

      const resolvedProposalId = String(proposalDoc.proposal_id ?? proposalDoc.id ?? proposalFlag)
      const proposalStatus =
        typeof proposalDoc.status === 'string' && proposalDoc.status.trim()
          ? proposalDoc.status.trim()
          : 'unknown'
      const isTerminalProposal = TERMINAL_PROPOSAL_STATUSES.has(proposalStatus)
      const terminalWarning = isTerminalProposal
        ? `Proposal '${resolvedProposalId}' is already in terminal status '${proposalStatus}' and is being re-tested; create a new proposal before attempting promotion.`
        : null
      const unknownProposalNotice =
        proposalStatus === 'unknown'
          ? `PROPOSAL_NOT_FOUND: Proposal "${resolvedProposalId}" was not found in target env "${env ?? 'local'}"; proposal_status is "unknown".`
          : null
      const proposalStatusMeta = {
        proposal_status: proposalStatus,
        notices: terminalWarning
          ? [terminalWarning]
          : unknownProposalNotice
            ? [unknownProposalNotice]
            : [],
        ...(terminalWarning
          ? {
              terminal_proposal: true,
              warning: terminalWarning,
            }
          : {}),
      }

      const explicitTouchedPaths = parseListFlag(getFlag(flags, 'touched-paths', 'touched_paths'))
      const storedTouchedPaths = [
        ...(Array.isArray(proposalDoc.touched_paths) ? proposalDoc.touched_paths.map(String) : []),
        ...extractPathsFromDiff(proposalDoc.diff_text),
      ]
      const touchedPaths = [...new Set([...storedTouchedPaths, ...explicitTouchedPaths])]
      const touchedSymbols = [
        ...new Set([
          ...(Array.isArray(proposalDoc.touched_symbols)
            ? proposalDoc.touched_symbols.map(String)
            : []),
          ...parseListFlag(getFlag(flags, 'touched-symbols', 'touched_symbols')),
        ]),
      ]

      const protectionZone = checkReadOnlyProtectionZone(touchedPaths, touchedSymbols)
      if (!protectionZone.allowed) {
        return {
          command_id: commandId,
          id: resolvedProposalId,
          proposal: resolvedProposalId,
          suite,
          ...proposalStatusMeta,
          protection_zone: protectionZone,
          verdict: 'regressed',
          promotable: false,
          requires_a4_human_approval: true,
          reasons: [`READ_ONLY_PROTECTION_ZONE_VIOLATION: ${protectionZone.violations.join(', ')}`],
        }
      }

      const singleVar = validateSingleVariableScope(touchedPaths)
      if (!singleVar.allowed) {
        return {
          command_id: commandId,
          id: resolvedProposalId,
          proposal: resolvedProposalId,
          suite,
          ...proposalStatusMeta,
          protection_zone: protectionZone,
          single_variable_scope: singleVar,
          verdict: 'regressed',
          promotable: false,
          requires_a4_human_approval: true,
          reasons: [singleVar.reason],
        }
      }

      const baselineFlag = getFlag(flags, 'baseline')
      const candidateFlag = getFlag(flags, 'candidate')
      let baselineSnap = coerceSnapshot(
        (baselineFlag ? loadSavedEvalSnapshot(String(baselineFlag), flags, cwd, ctx) : null) ??
          proposalDoc.baseline,
        String(baselineFlag ?? 'baseline'),
        suite,
        ctx,
      )
      let candidateSnap = coerceSnapshot(
        (candidateFlag ? loadSavedEvalSnapshot(String(candidateFlag), flags, cwd, ctx) : null) ??
          proposalDoc.candidate,
        String(candidateFlag ?? 'candidate'),
        suite,
        ctx,
      )
      let worktreeReplaySummary = null

      const replayCases = Array.isArray(proposalDoc.replay_cases)
        ? proposalDoc.replay_cases
        : Array.isArray(proposalDoc.cases)
          ? proposalDoc.cases
          : null

      if ((!baselineSnap || !candidateSnap) && replayCases && replayCases.length > 0) {
        const repoDir = proposalDoc.repo_dir ? resolve(cwd, String(proposalDoc.repo_dir)) : cwd
        const sharedSdkVersion = resolveCurrentSdkVersion({
          explicit: proposalDoc.sdk_version ? String(proposalDoc.sdk_version) : null,
          cliVersion: ctx.cliVersion ? String(ctx.cliVersion) : null,
          cwd: repoDir,
        })
        const baselineReplay = await runExecutableReplaySuiteInWorktree({
          repoDir,
          cases: replayCases,
          suiteId: suite,
          versionRef: `${resolvedProposalId}:baseline`,
          baseCommit: proposalDoc.base_commit ? String(proposalDoc.base_commit) : undefined,
          sdkVersion: sharedSdkVersion,
        })
        const candidateReplay = await runExecutableReplaySuiteInWorktree({
          repoDir,
          cases: replayCases,
          suiteId: suite,
          versionRef: `${resolvedProposalId}:candidate`,
          baseCommit: proposalDoc.base_commit
            ? String(proposalDoc.base_commit)
            : baselineReplay.snapshot.base_commit,
          sdkVersion: sharedSdkVersion,
          candidateDiffText:
            typeof proposalDoc.diff_text === 'string' ? proposalDoc.diff_text : undefined,
          candidateFiles:
            proposalDoc.candidate_files && typeof proposalDoc.candidate_files === 'object'
              ? proposalDoc.candidate_files
              : undefined,
        })
        baselineSnap = baselineReplay.snapshot
        candidateSnap = candidateReplay.snapshot
        worktreeReplaySummary = {
          executed: true,
          base_commit: baselineReplay.snapshot.base_commit,
          baseline_cases: baselineReplay.case_results,
          candidate_cases: candidateReplay.case_results,
        }
      }

      if (baselineSnap && candidateSnap) {
        const comparison = evalEngine.compareBlindReplay({
          baseline: baselineSnap,
          candidate: candidateSnap,
          candidate_touched_paths: touchedPaths,
        })
        if (proposalDoc.proposal_id && !isTerminalProposal) {
          upsertLocalProposals(
            [
              {
                ...proposalDoc,
                last_test_verdict: comparison.verdict,
                promotable: comparison.promotable,
                updated_at: new Date().toISOString(),
              },
            ],
            flags,
            cwd,
            ctx,
          )
        }
        return {
          command_id: commandId,
          id: resolvedProposalId,
          proposal: resolvedProposalId,
          suite,
          ...proposalStatusMeta,
          protection_zone: protectionZone,
          ...(worktreeReplaySummary ? { worktree_replay: worktreeReplaySummary } : {}),
          ...comparison,
        }
      }

      return {
        command_id: commandId,
        id: resolvedProposalId,
        proposal: resolvedProposalId,
        suite,
        ...proposalStatusMeta,
        protection_zone: protectionZone,
        verdict: 'inconclusive',
        promotable: false,
        requires_a4_human_approval: true,
        reasons: [
          'Protection zone passed; pass --baseline and --candidate replay snapshots to run full blind replay comparison',
        ],
      }
    }

    case 'ops.patrol.evolve.promote': {
      const rawProposal = getFlag(flags, 'id', 'proposal') ?? ctx.positionals?.[0]
      const proposal = typeof rawProposal === 'string' ? rawProposal.trim() : ''
      const approvalToken = String(
        getFlag(flags, 'approval-token', 'approval_token') ?? '',
      ).trim()
      const env = String(getFlag(flags, 'env') ?? 'sandbox').trim()
      const dryRun = resolveDryRun(flags, ctx)

      let storedProposal = proposal ? findSavedProposalById(proposal, flags, cwd, ctx) : null
      if (proposal && env !== 'local' && Boolean(tryGetClient(flags, ctx, env))) {
        try {
          const remoteList = await fetchControlEvolutionProposals(flags, { env, limit: 200 }, ctx)
          const remoteDoc =
            remoteList.find((p) => String(p?.proposal_id ?? p?.id ?? '') === proposal) ?? null
          if (remoteDoc) {
            if (!storedProposal) {
              storedProposal = remoteDoc
            } else {
              const remoteStatus =
                typeof remoteDoc.status === 'string' ? remoteDoc.status.trim() : ''
              storedProposal = {
                ...remoteDoc,
                ...storedProposal,
                ...(TERMINAL_PROPOSAL_STATUSES.has(remoteStatus) ? { status: remoteStatus } : {}),
              }
            }
          }
        } catch {
          // ignore offline/mock error if promoting standalone proposal ID
        }
      }

      const explicitPromotePaths = parseListFlag(getFlag(flags, 'touched-paths', 'touched_paths'))
      const storedPromotePaths = [
        ...(Array.isArray(storedProposal?.touched_paths)
          ? storedProposal.touched_paths.map(String)
          : []),
        ...extractPathsFromDiff(storedProposal?.diff_text),
      ]
      const touchedPaths = [...new Set([...storedPromotePaths, ...explicitPromotePaths])]
      const touchedSymbols = [
        ...new Set([
          ...(Array.isArray(storedProposal?.touched_symbols)
            ? storedProposal.touched_symbols.map(String)
            : []),
          ...parseListFlag(getFlag(flags, 'touched-symbols', 'touched_symbols')),
        ]),
      ]

      const autonomyDecision = evaluateAutonomyDecision({
        policy: { level: 'A4' },
        action_kind: 'production_release',
        changed_paths: touchedPaths,
        touched_symbols: touchedSymbols,
        triggered_a4_actions: ['skill_lock_promotion'],
      })

      // Gate 0: Protection zone check
      const protectionZone = checkReadOnlyProtectionZone(touchedPaths, touchedSymbols)
      if (!protectionZone.allowed) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          requires_a4_human_approval: true,
          decision: 'blocked_readonly',
          autonomy_decision: autonomyDecision,
          reasons: autonomyDecision.reasons,
        }
      }

      // Gate 1: Terminal proposal status rejection (rejected | rolled_back | promoted | archived)
      const storedStatus =
        typeof storedProposal?.status === 'string' ? storedProposal.status.trim() : ''
      if (storedStatus && TERMINAL_PROPOSAL_STATUSES.has(storedStatus)) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          proposal_status: storedStatus,
          requires_a4_human_approval: true,
          decision: 'require_human',
          autonomy_decision: autonomyDecision,
          reasons: [
            `PROPOSAL_TERMINAL_STATE: Proposal '${proposal}' is in terminal status '${storedStatus}' and cannot be promoted`,
          ],
        }
      }

      // Gate 2: Single-variable scope enforced on UNION of stored + explicit paths
      const singleVar = validateSingleVariableScope(touchedPaths)
      if (!singleVar.allowed) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          requires_a4_human_approval: true,
          decision: 'require_human',
          autonomy_decision: autonomyDecision,
          reasons: [singleVar.reason],
        }
      }

      // Gate 3: Mandatory blind-replay verification gate
      const comparisonFlag = getFlag(flags, 'comparison', 'verdict-file')
      let comparison = null
      if (comparisonFlag) {
        comparison = tryReadJsonFile(String(comparisonFlag), cwd)
        if (!comparison) {
          throw new Error(`Comparison verdict file not found or invalid JSON: ${comparisonFlag}`)
        }
        if (comparison.verdict !== 'improved' || comparison.promotable !== true) {
          return {
            command_id: commandId,
            id: proposal,
            proposal,
            env,
            promoted: false,
            blocked: true,
            requires_a4_human_approval: true,
            decision: 'require_human',
            autonomy_decision: autonomyDecision,
            reasons: [
              `Blind replay verdict '${comparison.verdict ?? 'unknown'}' is not promotable`,
              ...(Array.isArray(comparison.reasons) ? comparison.reasons : []),
            ],
          }
        }
      } else if (!storedProposal || storedProposal.promotable !== true) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          requires_a4_human_approval: true,
          decision: 'require_human',
          autonomy_decision: autonomyDecision,
          reasons: [
            storedProposal
              ? `BLIND_REPLAY_REQUIRED: Proposal '${proposal}' has not passed blind replay verification (promotable=${String(storedProposal.promotable ?? 'unset')}, verdict=${storedProposal.last_test_verdict ?? 'not_tested'})`
              : `BLIND_REPLAY_REQUIRED: Proposal '${proposal}' has no passing blind replay verdict; run 'ops patrol evolve test' with baseline/candidate snapshots or pass --comparison`,
          ],
        }
      }

      const tokenVerification = proposal
        ? verifyHumanApprovalToken({ token: approvalToken, proposalId: proposal })
        : { valid: false, reason: 'missing_proposal_id' }

      if (!proposal || !tokenVerification.valid) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          requires_a4_human_approval: true,
          decision: autonomyDecision.decision,
          autonomy_decision: autonomyDecision,
          reasons: [
            `A4_HARD_GUARDRAIL:skill_lock_promotion requires a cryptographically signed human --approval-token bound to proposal_id (${tokenVerification.reason ?? 'invalid_token'})`,
            ...autonomyDecision.reasons,
          ],
        }
      }

      // Gate 4: Approval token replay protection
      const fullTokenHash = createHash('sha256').update(approvalToken).digest('hex')
      const tokenDigest = `sha256:${fullTokenHash.slice(0, 16)}`
      const fullTokenDigest = `sha256:${fullTokenHash}`
      if (isApprovalTokenConsumed({ tokenDigest, fullTokenDigest }, flags, cwd, ctx)) {
        return {
          command_id: commandId,
          id: proposal,
          proposal,
          env,
          promoted: false,
          blocked: true,
          replay_token_rejected: true,
          requires_a4_human_approval: true,
          decision: 'require_human',
          autonomy_decision: autonomyDecision,
          reasons: [
            `replay_token_rejected: Approval token digest '${tokenDigest}' has already been consumed and cannot be replayed`,
          ],
        }
      }

      const promotionId = `promo-${randomUUID().slice(0, 8)}`
      let lockFile = null
      let aisaasLockFile = null
      let promotedVersion = null
      let promotedDigest = null
      let remoteSynced = false

      if (!dryRun) {
        const nowIso = new Date().toISOString()
        const lockEntry = {
          action: 'promote',
          promotion_id: promotionId,
          proposal_id: proposal,
          target_workflow: storedProposal?.target_workflow ?? storedProposal?.target_id ?? null,
          target_skill: storedProposal?.target_skill ?? null,
          version: storedProposal?.candidate_version ?? storedProposal?.version ?? null,
          env,
          approval_token_digest: tokenDigest,
          approval_token_full_digest: fullTokenDigest,
          approval_scheme: tokenVerification.scheme ?? null,
          occurred_at: nowIso,
        }
        const lockWriteRes = writePromotedAisaasLock(lockEntry, flags, cwd, ctx)
        aisaasLockFile = lockWriteRes.lockFile
        promotedVersion = lockWriteRes.version
        promotedDigest = lockWriteRes.digest
        lockEntry.promoted_version = promotedVersion
        lockEntry.promoted_digest = promotedDigest
        lockEntry.version = promotedVersion ?? lockEntry.version
        lockEntry.digest = promotedDigest

        lockFile = appendEvolutionLockEntry(lockEntry, flags, ctx)
        recordConsumedApprovalToken(
          {
            digest: fullTokenDigest,
            short_digest: tokenDigest,
            proposal_id: proposal,
            promotion_id: promotionId,
            env,
            consumed_at: nowIso,
          },
          flags,
          ctx,
        )
        upsertLocalProposals(
          [
            {
              ...(storedProposal ?? { proposal_id: proposal }),
              proposal_id: proposal,
              status: 'promoted',
              promoted_at: nowIso,
              promotion_id: promotionId,
              promoted_version: promotedVersion,
              promoted_digest: promotedDigest,
              approval_token_digest: tokenDigest,
              approval_token_full_digest: fullTokenDigest,
              approval_scheme: tokenVerification.scheme ?? null,
              approved_by: tokenVerification.approver ?? null,
              env,
            },
          ],
          flags,
          cwd,
          ctx,
        )

        const client = env !== 'local' ? tryGetClient(flags, ctx, env) : null
        if (client) {
          try {
            await client.requestJson(
              'POST',
              `/v1/control/evolution/proposals/${encodeURIComponent(proposal)}/decision`,
              {
                decision: 'approve_promote',
                note: `approval_token_digest=${tokenDigest}`,
              },
            )
            remoteSynced = true
          } catch {
            remoteSynced = false
            // Best-effort Control Plane decision sync
          }
        }
      }

      return {
        command_id: commandId,
        promotion_id: promotionId,
        id: proposal,
        proposal,
        env,
        promoted: !dryRun,
        blocked: false,
        dry_run: dryRun,
        remote_synced: remoteSynced,
        requires_a4_human_approval: true,
        human_approval_verified: true,
        approval_scheme: tokenVerification.scheme ?? null,
        approval_token_digest: tokenDigest,
        ...(promotedVersion ? { promoted_version: promotedVersion } : {}),
        ...(promotedDigest ? { promoted_digest: promotedDigest } : {}),
        autonomy_decision: autonomyDecision,
        lock_target: 'aisaas.lock',
        ...(aisaasLockFile ? { aisaas_lock_file: aisaasLockFile } : {}),
        ...(lockFile ? { lock_store_file: lockFile } : {}),
        comparison_verdict: comparison?.verdict ?? storedProposal?.last_test_verdict ?? null,
      }
    }

    case 'ops.patrol.evolve.rollback': {
      const workflow = String(getFlag(flags, 'workflow') ?? '').trim()
      const toVersion = String(getFlag(flags, 'to-version', 'to_version') ?? '').trim()
      const explicitToDigestRaw = getFlag(flags, 'to-digest', 'to_digest')
      const explicitToDigest =
        explicitToDigestRaw !== undefined ? String(explicitToDigestRaw).trim() : ''
      const targetProposalId = getFlag(flags, 'id', 'proposal')
        ? String(getFlag(flags, 'id', 'proposal')).trim()
        : null
      const env = String(getFlag(flags, 'env') ?? 'sandbox').trim()
      const dryRun = resolveDryRun(flags, ctx)
      const reason = String(getFlag(flags, 'reason') ?? 'canary_regression_rollback')

      if (!workflow || !toVersion) {
        throw new Error('ops.patrol.evolve.rollback requires --workflow and --to-version')
      }
      if (!VALID_VERSION_RE.test(toVersion)) {
        throw new Error(
          `Invalid --to-version '${toVersion}': must be a valid version identifier matching ${VALID_VERSION_RE}`,
        )
      }
      if (explicitToDigest && !VALID_SHA256_DIGEST_RE.test(explicitToDigest)) {
        throw new Error(
          `Invalid --to-digest '${explicitToDigest}': expected sha256:<16-64 hex chars>`,
        )
      }

      const knownWorkflow = Boolean(CLOSED_LOOP_WORKFLOWS[workflow])
      const localStore = readLocalEvolutionProposals({ ...flags, file: undefined }, cwd, ctx)
      const lockStore = readEvolutionLocks(flags, ctx)
      const knownInProposals = localStore.proposals.some(
        (p) =>
          p?.target_workflow === workflow ||
          p?.target_skill === workflow ||
          p?.target_id === workflow,
      )
      const knownInLocks = lockStore.entries.some(
        (e) => e?.target_workflow === workflow || e?.target_skill === workflow || e?.workflow === workflow,
      )
      const knownSkillDir =
        existsSync(join(resolveHomeDir(), '.agents', 'skills', workflow, 'SKILL.md')) ||
        existsSync(resolve(cwd, 'skills', workflow, 'SKILL.md'))

      if (!knownWorkflow && !knownInProposals && !knownInLocks && !knownSkillDir) {
        throw new Error(
          `Unknown workflow or locked skill '${workflow}'. Expected one of [${Object.keys(CLOSED_LOOP_WORKFLOWS).join(', ')}] or an existing locked skill`,
        )
      }

      const historyCheck = inspectRollbackHistory(
        workflow,
        toVersion,
        localStore.proposals,
        lockStore.entries,
        flags,
        cwd,
        ctx,
      )
      let resolvedDigest = historyCheck.digest
      let digestSource = historyCheck.source
      if (resolvedDigest && explicitToDigest && resolvedDigest !== explicitToDigest) {
        throw new Error(
          `Digest mismatch for '${workflow}@${toVersion}': lock history recorded '${resolvedDigest}' but --to-digest specified '${explicitToDigest}'`,
        )
      }
      if (!resolvedDigest) {
        if (explicitToDigest) {
          resolvedDigest = explicitToDigest
          digestSource = 'explicit_to_digest'
        } else {
          throw new Error(
            `Rollback target version '${toVersion}' for '${workflow}' was not found in lock/proposal history with a verifiable digest. Specify a historical version from aisaas.lock or pass a verifiable --to-digest sha256:<hex>.`,
          )
        }
      }

      const rollbackId = `rb-${randomUUID().slice(0, 8)}`
      let lockFile = null
      let aisaasLockFile = null
      let remoteSynced = false
      const rolledBackProposalIds = []

      if (!dryRun) {
        const nowIso = new Date().toISOString()
        const rollbackEntry = {
          action: 'rollback',
          rollback_id: rollbackId,
          workflow,
          to_version: toVersion,
          digest: resolvedDigest,
          digest_source: digestSource,
          env,
          reason,
          occurred_at: nowIso,
        }
        aisaasLockFile = revertAisaasLockVersion(rollbackEntry, flags, cwd, ctx)
        lockFile = appendEvolutionLockEntry(rollbackEntry, flags, ctx)

        // Only mark the single active promoted proposal superseded by this rollback (never batch-mark all history)
        const matchingPromoted = localStore.proposals.filter(
          (p) =>
            p &&
            p.status === 'promoted' &&
            (p.target_workflow === workflow ||
              p.target_skill === workflow ||
              p.target_id === workflow),
        )
        let targetToMark = null
        if (targetProposalId) {
          targetToMark =
            localStore.proposals.find(
              (p) => p && p.status === 'promoted' && String(p.proposal_id) === targetProposalId,
            ) ?? null
        } else if (historyCheck.currentLockRecord?.proposal_id) {
          targetToMark =
            matchingPromoted.find(
              (p) => String(p.proposal_id) === String(historyCheck.currentLockRecord.proposal_id),
            ) ?? null
        } else if (historyCheck.currentLockRecord?.version) {
          targetToMark =
            matchingPromoted.find(
              (p) =>
                String(p.promoted_version ?? p.version ?? '') ===
                String(historyCheck.currentLockRecord.version),
            ) ?? null
        }
        if (!targetToMark && !targetProposalId && matchingPromoted.length > 0) {
          targetToMark = [...matchingPromoted].sort((a, b) =>
            String(b.promoted_at ?? b.updated_at ?? '').localeCompare(
              String(a.promoted_at ?? a.updated_at ?? ''),
            ),
          )[0]
        }

        if (targetToMark) {
          rolledBackProposalIds.push(String(targetToMark.proposal_id))
          upsertLocalProposals(
            [
              {
                ...targetToMark,
                status: 'rolled_back',
                rolled_back_to: toVersion,
                rolled_back_to_digest: resolvedDigest,
                rolled_back_at: nowIso,
                rollback_id: rollbackId,
                rollback_reason: reason,
              },
            ],
            flags,
            cwd,
            ctx,
          )
        }

        const client = env !== 'local' ? tryGetClient(flags, ctx, env) : null
        if (client) {
          try {
            const syncProposalId =
              rolledBackProposalIds[0] ??
              targetProposalId ??
              (historyCheck.currentLockRecord?.proposal_id
                ? String(historyCheck.currentLockRecord.proposal_id)
                : null)
            if (syncProposalId) {
              await client.requestJson(
                'POST',
                `/v1/control/evolution/proposals/${encodeURIComponent(syncProposalId)}/decision`,
                {
                  decision: 'rollback',
                  note: `rollback_id=${rollbackId}; to_version=${toVersion}; to_digest=${resolvedDigest}; reason=${reason}`,
                },
              )
            } else {
              await client.requestJson('POST', '/v1/control/evolution/rollbacks', {
                rollback_id: rollbackId,
                workflow,
                to_version: toVersion,
                to_digest: resolvedDigest,
                env: env === 'production' ? 'production' : 'sandbox',
                reason,
              })
            }
            remoteSynced = true
          } catch {
            remoteSynced = false
            // Best-effort Control Plane rollback sync
          }
        }
      }

      return {
        command_id: commandId,
        rollback_id: rollbackId,
        workflow,
        known_workflow: knownWorkflow,
        to_version: toVersion,
        digest: resolvedDigest,
        digest_source: digestSource,
        env,
        reason,
        dry_run: dryRun,
        rolled_back: !dryRun,
        remote_synced: remoteSynced,
        rolled_back_proposal_ids: rolledBackProposalIds,
        lock_action: 'revert_to_version',
        lock_target: 'aisaas.lock',
        ...(aisaasLockFile ? { aisaas_lock_file: aisaasLockFile } : {}),
        ...(lockFile ? { lock_store_file: lockFile } : {}),
      }
    }

    default:
      throw new Error(`Unknown patrol evolve command: ${commandId}`)
  }
}
