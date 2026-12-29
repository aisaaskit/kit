import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES, projectApiPath, type CommandSpec } from '@aisaaskit/contracts'
import { writeFileAtomicSecure } from '../../core/atomic-fs.js'
import { loadAppLinksState } from '../../core/app-links.js'
import { getStringFlag } from '../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  asPlainRecord,
  DashboardHttpError,
  isUnmatchedRoute404,
  loadJsonFileInput,
  parseOptionalFloat,
  parseOptionalInt,
  parseStringList,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  wrapDashboardError,
} from './client.js'
import { STOP_EXPERIMENT_VERDICTS, type LocalReleaseEntry } from './types.js'

function isPlaceholderCommitSha(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && /^0+$/.test(trimmed)
}

function isPlaceholderReleaseId(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && (/^rel[-_]?0+$/i.test(trimmed) || /^0+$/.test(trimmed))
}

function resolveChangeProjectDir(ctx: CommandContext, appId: string): string {
  const explicitDir = getStringFlag(ctx.flags, 'dir')?.trim()
  if (explicitDir) {
    return resolve(ctx.cwd, explicitDir)
  }
  if (appId) {
    const linked = loadAppLinksState().apps?.[appId]
    if (linked?.local_dir && existsSync(linked.local_dir)) {
      return resolve(linked.local_dir)
    }
  }
  if (ctx.projectDir && existsSync(ctx.projectDir)) {
    return resolve(ctx.projectDir)
  }
  return resolve(ctx.cwd)
}

function readGitHeadCommit(projectDir: string): string | null {
  if (!existsSync(projectDir)) return null
  try {
    const res = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
    if (res.status !== 0) return null
    const sha = (res.stdout ?? '').trim()
    if (sha.length >= 7 && /^[0-9a-f]+$/i.test(sha) && !isPlaceholderCommitSha(sha)) {
      return sha
    }
    return null
  } catch {
    return null
  }
}

function readGitHeadTimestamp(projectDir: string): string | null {
  if (!existsSync(projectDir)) return null
  try {
    const res = spawnSync('git', ['show', '-s', '--format=%cI', 'HEAD'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
    if (res.status !== 0) return null
    const raw = (res.stdout ?? '').trim()
    const ts = Date.parse(raw)
    return Number.isFinite(ts) ? new Date(ts).toISOString() : null
  } catch {
    return null
  }
}

function shouldSyncLocalGrowthLedger(
  projectDir: string,
  ctx: CommandContext,
  appId: string,
): boolean {
  if (!existsSync(projectDir)) return false
  if (getStringFlag(ctx.flags, 'dir')?.trim()) return true
  const linked = appId ? loadAppLinksState().apps?.[appId] : undefined
  if (linked?.local_dir && resolve(linked.local_dir) === projectDir) return true
  if (ctx.projectDir && resolve(ctx.projectDir) === projectDir) return true
  return (
    existsSync(resolve(projectDir, '.aisaas')) ||
    existsSync(resolve(projectDir, 'aisaas.config.ts')) ||
    existsSync(resolve(projectDir, 'aisaas.json')) ||
    existsSync(resolve(projectDir, 'package.json'))
  )
}

function readExistingGrowthLedger(ledgerPath: string, appId: string): Record<string, unknown> {
  if (existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) }
      }
    } catch {
      // Fall back to fresh ledger structure if existing file is corrupted
    }
  }
  return {
    schema_version: 1,
    project_id: appId,
    updated_at: new Date().toISOString(),
    changes: [],
    experiments: [],
    active_hypotheses: [],
  }
}

function syncLocalGrowthLedgerChange(
  projectDir: string,
  appId: string,
  entry: Record<string, unknown>,
): string | null {
  try {
    const ledgerPath = resolve(projectDir, '.aisaas', 'state', 'growth-ledger.json')
    const ledger = readExistingGrowthLedger(ledgerPath, appId)
    const changes = Array.isArray(ledger.changes)
      ? [...(ledger.changes as Array<Record<string, unknown>>)]
      : []
    const hypotheses = Array.isArray(ledger.active_hypotheses)
      ? [...(ledger.active_hypotheses as Array<Record<string, unknown>>)]
      : []

    const changeId = typeof entry.change_id === 'string' ? entry.change_id : ''
    const idemKey = typeof entry.idempotency_key === 'string' ? entry.idempotency_key : ''
    const matchIdx = changes.findIndex(
      (c) =>
        (changeId && c.change_id === changeId) ||
        (idemKey && c.idempotency_key === idemKey),
    )
    if (matchIdx >= 0) {
      changes[matchIdx] = { ...changes[matchIdx], ...entry }
    } else {
      changes.push(entry)
    }

    const hypEntry: Record<string, unknown> = {
      ...(changeId ? { change_id: changeId } : {}),
      ...(idemKey ? { idempotency_key: idemKey } : {}),
      env: entry.env,
      summary: entry.summary,
      hypothesis: entry.hypothesis,
      expected_metric: entry.expected_metric,
      direction: entry.direction,
      commit_sha: entry.commit_sha ?? null,
      release_id: entry.release_id ?? null,
      deployed_at: entry.deployed_at ?? null,
      status: 'logged',
      updated_at: new Date().toISOString(),
    }
    const hypIdx = hypotheses.findIndex(
      (h) =>
        (changeId && h.change_id === changeId) ||
        (idemKey && h.idempotency_key === idemKey),
    )
    if (hypIdx >= 0) {
      hypotheses[hypIdx] = { ...hypotheses[hypIdx], ...hypEntry }
    } else {
      hypotheses.push(hypEntry)
    }

    const nextLedger = {
      ...ledger,
      schema_version: 1,
      project_id: appId,
      updated_at: new Date().toISOString(),
      changes,
      active_hypotheses: hypotheses,
    }
    writeFileAtomicSecure(ledgerPath, `${JSON.stringify(nextLedger, null, 2)}\n`, 0o644)
    return ledgerPath
  } catch {
    return null
  }
}

function syncLocalGrowthLedgerExperiment(
  projectDir: string,
  appId: string,
  entry: Record<string, unknown>,
): string | null {
  try {
    const ledgerPath = resolve(projectDir, '.aisaas', 'state', 'growth-ledger.json')
    const ledger = readExistingGrowthLedger(ledgerPath, appId)
    const experiments = Array.isArray(ledger.experiments)
      ? [...(ledger.experiments as Array<Record<string, unknown>>)]
      : []
    const hypotheses = Array.isArray(ledger.active_hypotheses)
      ? [...(ledger.active_hypotheses as Array<Record<string, unknown>>)]
      : []

    const experimentId = typeof entry.experiment_id === 'string' ? entry.experiment_id : ''
    const changeId = typeof entry.change_id === 'string' ? entry.change_id : ''

    const expIdx = experiments.findIndex((e) => experimentId && e.experiment_id === experimentId)
    if (expIdx >= 0) {
      experiments[expIdx] = { ...experiments[expIdx], ...entry }
    } else {
      experiments.push(entry)
    }

    const windowDays =
      typeof entry.window_days === 'number' && Number.isFinite(entry.window_days)
        ? entry.window_days
        : 14
    const startedMs =
      typeof entry.started_at === 'string' && Number.isFinite(Date.parse(entry.started_at))
        ? Date.parse(entry.started_at)
        : Date.now()
    const evalAfter = new Date(startedMs + windowDays * 86_400_000).toISOString()

    const hypPatch: Record<string, unknown> = {
      ...(experimentId ? { experiment_id: experimentId } : {}),
      ...(changeId ? { change_id: changeId } : {}),
      env: entry.env,
      name: entry.name,
      hypothesis: entry.hypothesis,
      primary_metric: entry.primary_metric,
      ...(entry.baseline_value !== undefined ? { baseline_value: entry.baseline_value } : {}),
      window_days: windowDays,
      ...(entry.min_sample_size !== undefined ? { min_sample_size: entry.min_sample_size } : {}),
      eval_after: evalAfter,
      status: String(entry.status ?? 'running'),
      updated_at: new Date().toISOString(),
    }

    const hypIdx = hypotheses.findIndex(
      (h) =>
        (experimentId && h.experiment_id === experimentId) ||
        (changeId && h.change_id === changeId),
    )
    if (hypIdx >= 0) {
      hypotheses[hypIdx] = { ...hypotheses[hypIdx], ...hypPatch }
    } else {
      hypotheses.push(hypPatch)
    }

    const nextLedger = {
      ...ledger,
      schema_version: 1,
      project_id: appId,
      updated_at: new Date().toISOString(),
      experiments,
      active_hypotheses: hypotheses,
    }
    writeFileAtomicSecure(ledgerPath, `${JSON.stringify(nextLedger, null, 2)}\n`, 0o644)
    return ledgerPath
  } catch {
    return null
  }
}

function readLocalReleaseEntries(projectDir: string): Array<{
  entry: LocalReleaseEntry
  ts: number
  sourcePriority: number
  order: number
}> {
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
    resolve(projectDir, '.aisaas', 'releases.json'),
  ]
  const entries: Array<{
    entry: LocalReleaseEntry
    ts: number
    sourcePriority: number
    order: number
  }> = []
  let order = 0
  for (let sourcePriority = 0; sourcePriority < candidates.length; sourcePriority++) {
    const file = candidates[sourcePriority]
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const releaseId = typeof rec.release_id === 'string' ? rec.release_id.trim() : ''
        if (!releaseId || isPlaceholderReleaseId(releaseId)) continue
        const recEnv = typeof rec.env === 'string' && rec.env.trim() ? rec.env.trim() : undefined
        const commitSha =
          typeof rec.commit_sha === 'string' && rec.commit_sha.trim()
            ? rec.commit_sha.trim()
            : undefined
        const deployedAt =
          typeof rec.deployed_at === 'string' && rec.deployed_at.trim()
            ? rec.deployed_at.trim()
            : undefined
        const createdAt =
          typeof rec.created_at === 'string' && rec.created_at.trim()
            ? rec.created_at.trim()
            : undefined
        const effectiveTsRaw = deployedAt || createdAt
        const ts = effectiveTsRaw ? Date.parse(effectiveTsRaw) : Number.NaN
        entries.push({
          entry: {
            release_id: releaseId,
            ...(recEnv ? { env: recEnv } : {}),
            ...(commitSha ? { commit_sha: commitSha } : {}),
            ...(deployedAt ? { deployed_at: deployedAt } : {}),
            ...(createdAt ? { created_at: createdAt } : {}),
          },
          ts: Number.isFinite(ts) ? ts : -Infinity,
          sourcePriority,
          order: order++,
        })
      }
    } catch {
      // Ignore malformed releases.json
    }
  }
  entries.sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts
    if (a.sourcePriority !== b.sourcePriority) return a.sourcePriority - b.sourcePriority
    return b.order - a.order
  })
  return entries
}

function readLatestLocalRelease(
  projectDir: string,
  env: 'sandbox' | 'production',
): LocalReleaseEntry | null {
  const matched = readLocalReleaseEntries(projectDir).filter((item) => item.entry.env === env)
  return matched[0]?.entry ?? null
}

function findLocalReleaseById(
  projectDir: string,
  releaseId: string,
  env: 'sandbox' | 'production',
): LocalReleaseEntry | null {
  const all = readLocalReleaseEntries(projectDir)
  const exactEnvMatch = all.find(
    (item) => item.entry.release_id === releaseId && item.entry.env === env,
  )
  if (exactEnvMatch) return exactEnvMatch.entry
  const anyMatch = all.find((item) => item.entry.release_id === releaseId)
  return anyMatch?.entry ?? null
}

export const GROWTH_CHANGE_LOG_SPEC: CommandSpec = {
  id: 'growth.change.log',
  path: ['growth', 'change', 'log'],
  summary: 'Record an idempotent release or growth change with commit lineage, hypothesis, expected metric, and guardrails',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      dir: { type: 'string', description: 'Local project repository directory (defaults to linked --project dir or cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      key: { type: 'string', description: 'Idempotency key (defaults to deterministic hash of summary + commit)' },
      category: { type: 'string', description: 'Change category (e.g. copy, seo, pricing, onboarding, ui)' },
      summary: { type: 'string', description: 'Concise summary title of the shipped change' },
      title: { type: 'string', description: 'Alias for --summary' },
      'commit-sha': { type: 'string', description: 'Git commit SHA (min 7 chars; auto-read from git rev-parse HEAD if omitted)' },
      'release-id': { type: 'string', description: 'Release identifier (alias for --deploy-id; auto-read from .aisaas/state/releases.json if omitted)' },
      'deploy-id': { type: 'string', description: 'Release or deployment identifier (auto-read from .aisaas/state/releases.json if omitted)' },
      'deployed-at': { type: 'string', description: 'ISO-8601 deployment timestamp override (defaults to matched release deployed_at || created_at in .aisaas/state/releases.json, or current time)' },
      hypothesis: { type: 'string', description: 'Falsifiable causal hypothesis for this change' },
      'expected-metric': { type: 'string', description: 'Primary metric expected to move (e.g. first_value_rate)' },
      direction: { type: 'string', enum: ['up', 'down'], description: 'Expected metric movement direction (default: up)' },
      guardrails: { type: 'string', description: 'Comma-separated guardrail metrics' },
      'finding-ids': { type: 'string', description: 'Comma-separated ticket or finding IDs addressed' },
      file: { type: 'string', description: 'Optional JSON file with change payload fields' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      change_id: { type: 'string' },
      idempotent_replay: { type: 'boolean' },
      change: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging a deployed product, SEO, or conversion change before opening an experiment observation window'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth change log --project chaos --env production --summary "Hero CTA copy update" --hypothesis "Clearer CTA lifts tool starts" --expected-metric first_value_rate --commit-sha abc1234 --deploy-id rel-01 --json',
    'aisaaskit growth change log --project chaos --env production --file change.json --json',
  ],
}

export const GROWTH_CHANGE_LIST_SPEC: CommandSpec = {
  id: 'growth.change.list',
  path: ['growth', 'change', 'list'],
  summary: 'List recorded product and growth changes for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      key: { type: 'string', description: 'Optional idempotency key filter' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      changes: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reviewing recent shipped changes to correlate metric shifts'],
  avoidWhen: [],
  examples: ['aisaaskit growth change list --project chaos --env production --json'],
}

export const GROWTH_EXPERIMENT_CREATE_SPEC: CommandSpec = {
  id: 'growth.experiment.create',
  path: ['growth', 'experiment', 'create'],
  summary: 'Create a bounded observation-window growth experiment linked to a logged change',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      'change-id': { type: 'string', description: 'Linked change_id from `growth change log`' },
      name: { type: 'string', description: 'Short experiment name' },
      hypothesis: { type: 'string', description: 'Falsifiable experiment hypothesis' },
      'primary-metric': { type: 'string', description: 'Primary 1P evaluation metric (e.g. first_value_rate)' },
      'baseline-value': { type: 'number', description: 'Optional baseline metric value before change' },
      'min-sample-size': { type: 'number', description: 'Minimum sample size required before verdict (default: 100)' },
      'window-days': { type: 'number', description: 'Observation window duration in days (default: 14)' },
      'target-page': { type: 'string', description: 'Optional target route path' },
      guardrails: { type: 'string', description: 'Optional comma-separated guardrail metrics' },
      file: { type: 'string', description: 'Optional JSON file with experiment parameters' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiment_id: { type: 'string' },
      status: { type: 'string' },
      window_days: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Starting a disciplined observation window after deploying a single-canary growth change'],
  avoidWhen: ['Another experiment or ML canary is already active on the same app'],
  examples: [
    'aisaaskit growth experiment create --project chaos --env production --change-id chg-01 --name "Hero CTA" --hypothesis "Higher tool starts" --primary-metric first_value_rate --window-days 14 --min-sample-size 200 --json',
  ],
}

export const GROWTH_EXPERIMENT_LIST_SPEC: CommandSpec = {
  id: 'growth.experiment.list',
  path: ['growth', 'experiment', 'list'],
  summary: 'List active and historical growth experiments for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiments: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking running experiments and observation window completion dates'],
  avoidWhen: [],
  examples: ['aisaaskit growth experiment list --project chaos --env production --json'],
}

export const GROWTH_EXPERIMENT_EVALUATE_SPEC: CommandSpec = {
  id: 'growth.experiment.evaluate',
  path: ['growth', 'experiment', 'evaluate'],
  summary: 'Evaluate an experiment against its observation window, minimum sample size, and native 1P conversion events',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      id: { type: 'string', description: 'Experiment ID (can also be passed as positional <id>)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiment_id: { type: 'string' },
      verdict: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Computing experiment verdict once window_days and min_sample_size are satisfied'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth experiment evaluate exp-01 --project chaos --env production --json',
    'aisaaskit growth experiment evaluate --id exp-01 --project chaos --env production --json',
  ],
}

export const GROWTH_EXPERIMENT_STOP_SPEC: CommandSpec = {
  id: 'growth.experiment.stop',
  path: ['growth', 'experiment', 'stop'],
  summary: 'Stop a running experiment and record final verdict and rationale',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      id: { type: 'string', description: 'Experiment ID (can also be passed as positional <id>)' },
      verdict: {
        type: 'string',
        enum: [...STOP_EXPERIMENT_VERDICTS],
        description: 'Final verdict (win, loss, inconclusive, rollback, keep, improved, regressed, unchanged)',
      },
      reason: { type: 'string', description: 'Reason for stopping the experiment' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      stopped_at: { type: 'string' },
      verdict: { type: ['string', 'null'] },
      verdict_id: { type: ['string', 'null'] },
      reason: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Closing a completed experiment or halting early due to a P0 guardrail regression'],
  avoidWhen: ['Aborting an healthy experiment inside its observation window without P0 evidence'],
  examples: [
    'aisaaskit growth experiment stop exp-01 --project chaos --env production --verdict rollback --reason "P0 regression" --json',
  ],
}

export async function handleGrowthChangeLog(ctx: CommandContext): Promise<CommandResult> {
  const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
  const appId =
    (
      getStringFlag(ctx.flags, 'project') ??
      ctx.project ??
      (typeof fileData.app === 'string' ? fileData.app : undefined) ??
      (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
      ''
    ).trim() || requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')

  const summary = (
    getStringFlag(ctx.flags, 'summary') ??
    getStringFlag(ctx.flags, 'title') ??
    (typeof fileData.summary === 'string' ? fileData.summary : undefined) ??
    (typeof fileData.title === 'string' ? fileData.title : undefined) ??
    ''
  ).trim()
  if (!summary) {
    throw new CliExecutionError({
      code: 'MISSING_CHANGE_SUMMARY',
      category: 'args',
      reason: 'Required --summary "<change title>" (or --title, or summary/title in --file) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const category = (
    getStringFlag(ctx.flags, 'category') ??
    (typeof fileData.category === 'string' ? fileData.category : undefined) ??
    ''
  ).trim() || undefined
  const hypothesis = (
    getStringFlag(ctx.flags, 'hypothesis') ??
    (typeof fileData.hypothesis === 'string' ? fileData.hypothesis : undefined) ??
    summary
  ).trim()
  const expectedMetric = (
    getStringFlag(ctx.flags, 'expected-metric') ??
    (typeof fileData.expected_metric === 'string' ? fileData.expected_metric : undefined) ??
    (typeof fileData.metric === 'string' ? fileData.metric : undefined) ??
    'primary_conversion_rate'
  ).trim()
  const directionRaw =
    getStringFlag(ctx.flags, 'direction') ??
    (typeof fileData.direction === 'string' ? fileData.direction : undefined) ??
    'up'
  const direction: 'up' | 'down' = directionRaw === 'down' ? 'down' : 'up'

  const projectDir = resolveChangeProjectDir(ctx, appId)
  const latestRelease = readLatestLocalRelease(projectDir, env)

  const explicitCommitSha = (
    getStringFlag(ctx.flags, 'commit-sha') ??
    (typeof fileData.commit_sha === 'string' ? fileData.commit_sha : undefined) ??
    ''
  ).trim()
  let commitSha: string | null = null
  if (explicitCommitSha) {
    if (isPlaceholderCommitSha(explicitCommitSha)) {
      throw new CliExecutionError({
        code: 'INVALID_COMMIT_SHA',
        category: 'args',
        reason: `Placeholder --commit-sha "${explicitCommitSha}" is not allowed. Omit --commit-sha to auto-read from git HEAD or pass a real commit SHA.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (explicitCommitSha.length < 7) {
      throw new CliExecutionError({
        code: 'INVALID_COMMIT_SHA',
        category: 'args',
        reason: `Invalid --commit-sha "${explicitCommitSha}": commit SHA must be at least 7 characters.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    commitSha = explicitCommitSha
  } else {
    const gitHead = readGitHeadCommit(projectDir)
    const releaseSha =
      latestRelease?.commit_sha &&
      latestRelease.commit_sha.length >= 7 &&
      !isPlaceholderCommitSha(latestRelease.commit_sha)
        ? latestRelease.commit_sha
        : null
    commitSha = gitHead ?? releaseSha
  }

  const explicitReleaseId = (
    getStringFlag(ctx.flags, 'release-id') ??
    getStringFlag(ctx.flags, 'deploy-id') ??
    (typeof fileData.release_id === 'string' ? fileData.release_id : undefined) ??
    (typeof fileData.deploy_id === 'string' ? fileData.deploy_id : undefined) ??
    ''
  ).trim()
  let releaseId: string | null = null
  let matchedRelease: LocalReleaseEntry | null = null
  if (explicitReleaseId) {
    if (isPlaceholderReleaseId(explicitReleaseId)) {
      throw new CliExecutionError({
        code: 'INVALID_RELEASE_ID',
        category: 'args',
        reason: `Placeholder --release-id / --deploy-id "${explicitReleaseId}" is not allowed. Omit it to auto-read from .aisaas/state/releases.json or pass a real release ID.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    releaseId = explicitReleaseId
    matchedRelease = findLocalReleaseById(projectDir, explicitReleaseId, env)
  } else {
    matchedRelease = latestRelease
    releaseId = latestRelease?.release_id ?? null
  }

  if (
    !commitSha &&
    matchedRelease?.commit_sha &&
    matchedRelease.commit_sha.length >= 7 &&
    !isPlaceholderCommitSha(matchedRelease.commit_sha)
  ) {
    commitSha = matchedRelease.commit_sha
  }

  const guardrails = parseStringList(ctx.flags.guardrails ?? fileData.guardrails)
  const findingIds = parseStringList(
    ctx.flags['finding-ids'] ?? fileData.finding_ids ?? fileData['finding-ids'],
  )
  const explicitDeployedAt = (
    getStringFlag(ctx.flags, 'deployed-at') ??
    (typeof fileData.deployed_at === 'string' ? fileData.deployed_at : undefined) ??
    ''
  ).trim()
  const matchedReleaseTimestamp =
    matchedRelease?.deployed_at || matchedRelease?.created_at || undefined
  const gitCommitTimestamp = !explicitDeployedAt && !matchedReleaseTimestamp
    ? readGitHeadTimestamp(projectDir)
    : null
  const deployedAt =
    explicitDeployedAt ||
    matchedReleaseTimestamp ||
    gitCommitTimestamp ||
    `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`
  const idempotencyKey = (
    getStringFlag(ctx.flags, 'key') ??
    (typeof fileData.idempotency_key === 'string' ? fileData.idempotency_key : undefined) ??
    (typeof fileData.key === 'string' ? fileData.key : undefined) ??
    `chg-${createHash('sha256').update(`${appId}:${env}:${commitSha ?? ''}:${releaseId ?? ''}:${summary}:${explicitDeployedAt}`).digest('hex').slice(0, 16)}`
  ).trim()

  const payload: Record<string, unknown> = {
    ...fileData,
    app_id: appId,
    project_id: appId,
    env,
    idempotency_key: idempotencyKey,
    title: summary,
    summary,
    ...(category ? { category } : {}),
    hypothesis,
    metric: expectedMetric,
    expected_metric: expectedMetric,
    direction,
    guardrails,
    release_id: releaseId,
    deploy_id: releaseId,
    commit_sha: commitSha,
    finding_ids: findingIds,
    deployed_at: deployedAt,
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_CHANGE_LOG_SPEC.id, { dry_run: true, payload })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard<Record<string, unknown>>(
      conn,
      'POST',
      projectApiPath(appId, env, '/changes'),
      payload,
    )
    let localLedgerPath: string | null = null
    if (shouldSyncLocalGrowthLedger(projectDir, ctx, appId)) {
      const rec = asPlainRecord(data)
      const changeRec = asPlainRecord(rec?.change)
      const resolvedChangeId =
        (typeof rec?.change_id === 'string' && rec.change_id) ||
        (typeof changeRec?.change_id === 'string' && changeRec.change_id) ||
        (typeof changeRec?.id === 'string' && changeRec.id) ||
        undefined
      localLedgerPath = syncLocalGrowthLedgerChange(projectDir, appId, {
        ...(resolvedChangeId ? { change_id: resolvedChangeId } : {}),
        idempotency_key: idempotencyKey,
        env,
        summary,
        ...(category ? { category } : {}),
        hypothesis,
        expected_metric: expectedMetric,
        direction,
        guardrails,
        commit_sha: commitSha,
        release_id: releaseId,
        deployed_at: deployedAt,
        recorded_at: new Date().toISOString(),
      })
    }
    const merged =
      data && typeof data === 'object' && !Array.isArray(data) && localLedgerPath
        ? { ...data, local_ledger_synced: true, local_ledger_path: localLedgerPath }
        : data
    return okResult(GROWTH_CHANGE_LOG_SPEC.id, merged)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthChangeList(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const key = getStringFlag(ctx.flags, 'key')?.trim()
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const suffix = key ? `/changes?key=${encodeURIComponent(key)}` : '/changes'
    const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, suffix))
    return okResult(GROWTH_CHANGE_LIST_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthExperimentCreate(ctx: CommandContext): Promise<CommandResult> {
  const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
  const appId =
    (
      getStringFlag(ctx.flags, 'project') ??
      ctx.project ??
      (typeof fileData.app === 'string' ? fileData.app : undefined) ??
      (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
      ''
    ).trim() || requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')

  const changeId = (
    getStringFlag(ctx.flags, 'change-id') ??
    (typeof fileData.change_id === 'string' ? fileData.change_id : undefined) ??
    (typeof fileData['change-id'] === 'string' ? String(fileData['change-id']) : undefined) ??
    ''
  ).trim()
  if (!changeId) {
    throw new CliExecutionError({
      code: 'MISSING_CHANGE_ID',
      category: 'args',
      reason: 'Required --change-id <change_id> (or change_id in --file) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const name = (
    getStringFlag(ctx.flags, 'name') ??
    (typeof fileData.name === 'string' ? fileData.name : undefined) ??
    `Experiment for ${changeId}`
  ).trim()
  const hypothesis = (
    getStringFlag(ctx.flags, 'hypothesis') ??
    (typeof fileData.hypothesis === 'string' ? fileData.hypothesis : undefined) ??
    name
  ).trim()
  const primaryMetric = (
    getStringFlag(ctx.flags, 'primary-metric') ??
    (typeof fileData.primary_metric === 'string' ? fileData.primary_metric : undefined) ??
    'first_value_rate'
  ).trim()
  const baselineValue = parseOptionalFloat(
    ctx.flags['baseline-value'] ?? fileData.baseline_value,
  )
  const minSampleSize = parseOptionalInt(
    ctx.flags['min-sample-size'] ?? fileData.min_sample_size,
  )
  const windowDays = parseOptionalInt(ctx.flags['window-days'] ?? fileData.window_days)
  const targetPage = (
    getStringFlag(ctx.flags, 'target-page') ??
    (typeof fileData.target_page === 'string' ? fileData.target_page : undefined) ??
    ''
  ).trim() || undefined
  const guardrails = parseStringList(ctx.flags.guardrails ?? fileData.guardrails)

  const payload: Record<string, unknown> = {
    ...fileData,
    change_id: changeId,
    name,
    hypothesis,
    primary_metric: primaryMetric,
    ...(targetPage ? { target_page: targetPage } : {}),
    ...(guardrails.length > 0 ? { guardrails } : {}),
    ...(baselineValue !== undefined ? { baseline_value: baselineValue } : {}),
    ...(minSampleSize !== undefined ? { min_sample_size: minSampleSize } : {}),
    ...(windowDays !== undefined ? { window_days: windowDays } : {}),
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_EXPERIMENT_CREATE_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      payload,
    })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  const projectDir = resolveChangeProjectDir(ctx, appId)
  try {
    const data = await requestDashboard<Record<string, unknown>>(
      conn,
      'POST',
      projectApiPath(appId, env, '/experiments'),
      payload,
    )
    let localLedgerPath: string | null = null
    if (shouldSyncLocalGrowthLedger(projectDir, ctx, appId)) {
      const rec = asPlainRecord(data)
      const expRec = asPlainRecord(rec?.experiment)
      const resolvedExpId =
        (typeof rec?.experiment_id === 'string' && rec.experiment_id) ||
        (typeof expRec?.experiment_id === 'string' && expRec.experiment_id) ||
        (typeof expRec?.id === 'string' && expRec.id) ||
        undefined
      localLedgerPath = syncLocalGrowthLedgerExperiment(projectDir, appId, {
        ...(resolvedExpId ? { experiment_id: resolvedExpId } : {}),
        change_id: changeId,
        env,
        name,
        hypothesis,
        primary_metric: primaryMetric,
        ...(baselineValue !== undefined ? { baseline_value: baselineValue } : {}),
        min_sample_size: minSampleSize ?? 100,
        window_days: windowDays ?? 14,
        ...(targetPage ? { target_page: targetPage } : {}),
        ...(guardrails.length > 0 ? { guardrails } : {}),
        status: String(rec?.status ?? expRec?.status ?? 'running'),
        started_at:
          (typeof expRec?.started_at === 'string' && expRec.started_at) ||
          (typeof rec?.started_at === 'string' && rec.started_at) ||
          new Date().toISOString(),
      })
    }
    const merged =
      data && typeof data === 'object' && !Array.isArray(data) && localLedgerPath
        ? { ...data, local_ledger_synced: true, local_ledger_path: localLedgerPath }
        : data
    return okResult(GROWTH_EXPERIMENT_CREATE_SPEC.id, merged)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthExperimentList(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, '/experiments'))
    return okResult(GROWTH_EXPERIMENT_LIST_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthExperimentEvaluate(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')
  const conn = resolveDashboardConnection(ctx, env)!
  let expId = (getStringFlag(ctx.flags, 'id') ?? ctx.positionals[0] ?? '').trim()

  try {
    if (!expId) {
      const listRaw = await requestDashboard<unknown>(
        conn,
        'GET',
        projectApiPath(appId, env, '/experiments'),
      )
      const listObj = asPlainRecord(listRaw)
      const allExps = Array.isArray(listRaw)
        ? listRaw
        : Array.isArray(listObj?.experiments)
          ? (listObj.experiments as unknown[])
          : Array.isArray(listObj?.items)
            ? (listObj.items as unknown[])
            : []
      const running = allExps
        .map((item) => asPlainRecord(item))
        .filter((rec): rec is Record<string, unknown> => {
          if (!rec) return false
          return String(rec.status ?? '').toLowerCase() === 'running'
        })
      if (running.length === 0) {
        throw new CliExecutionError({
          code: 'NO_RUNNING_EXPERIMENT',
          category: 'args',
          reason: `No running experiment found for project "${appId}" (${env}). Pass an explicit experiment ID (<id> or --id <experiment_id>).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Run \`aisaaskit growth experiment list --project ${appId} --env ${env} --json\` to inspect experiment IDs.`,
        })
      }
      if (running.length > 1) {
        const ids = running
          .map((r) => String(r.experiment_id ?? r.id ?? 'unknown'))
          .join(', ')
        throw new CliExecutionError({
          code: 'AMBIGUOUS_EXPERIMENT_ID',
          category: 'args',
          reason: `Found ${running.length} running experiments for project "${appId}" (${env}): ${ids}. Pass an explicit <id> or --id <experiment_id>.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const autoId = String(running[0]!.experiment_id ?? running[0]!.id ?? '').trim()
      if (!autoId) {
        throw new CliExecutionError({
          code: 'MISSING_EXPERIMENT_ID',
          category: 'args',
          reason: 'Running experiment record is missing an experiment_id.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      expId = autoId
    }

    let data: unknown
    try {
      data = await requestDashboard(
        conn,
        'GET',
        projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/evaluate?evaluate=1`),
      )
    } catch (err) {
      const errBody = err instanceof DashboardHttpError ? asPlainRecord(err.body) : null
      const isRoute404 =
        isUnmatchedRoute404(err) ||
        (err instanceof DashboardHttpError &&
          err.status === 404 &&
          errBody?.error === 'not_found')
      if (isRoute404) {
        try {
          data = await requestDashboard(
            conn,
            'GET',
            projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/evaluate`),
          )
        } catch (err2) {
          if (isUnmatchedRoute404(err2)) {
            data = await requestDashboard(
              conn,
              'GET',
              projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/verdict`),
            )
          } else {
            throw err2
          }
        }
      } else {
        throw err
      }
    }
    const notices: string[] = []
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const rec = data as Record<string, unknown>
      const verdict = rec.verdict && typeof rec.verdict === 'object' ? (rec.verdict as Record<string, unknown>) : null
      const exp = rec.experiment && typeof rec.experiment === 'object' ? (rec.experiment as Record<string, unknown>) : null
      const sampleSize = typeof verdict?.sample_size === 'number' ? verdict.sample_size : null
      const startedAtMs = typeof exp?.started_at === 'string' ? Date.parse(exp.started_at) : NaN
      if (sampleSize === 0 && Number.isFinite(startedAtMs) && Date.now() - startedAtMs > 12 * 3600_000) {
        notices.push(
          'Experiment sample_size is 0 in Console after >12h. Console evaluation reads native 1P events; if this project is bridge-only, verify experiment exposure counts in the app D1 database or enable native 1P event ingestion.',
        )
      }
    }
    return okResult(GROWTH_EXPERIMENT_EVALUATE_SPEC.id, data, notices.length > 0 ? { notices } : undefined)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthExperimentStop(ctx: CommandContext): Promise<CommandResult> {
  const expId = (getStringFlag(ctx.flags, 'id') ?? ctx.positionals[0] ?? '').trim()
  if (!expId) {
    throw new CliExecutionError({
      code: 'MISSING_EXPERIMENT_ID',
      category: 'args',
      reason: 'Required experiment ID (<id> or --id <experiment_id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const appId = requireAppId(ctx)
  const env = resolveRemoteEnv(ctx, 'production')
  const verdictRaw = (
    getStringFlag(ctx.flags, 'verdict') ??
    getStringFlag(ctx.flags, 'outcome') ??
    ''
  ).trim()
  const verdict = verdictRaw ? verdictRaw.toLowerCase() : undefined
  if (
    verdict &&
    !(STOP_EXPERIMENT_VERDICTS as readonly string[]).includes(verdict)
  ) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${verdictRaw}" for --verdict. Expected one of: ${STOP_EXPERIMENT_VERDICTS.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const reason = getStringFlag(ctx.flags, 'reason')?.trim()

  const payload: Record<string, unknown> = {
    ...(verdict ? { verdict } : {}),
    ...(reason ? { reason } : {}),
  }

  if (ctx.dryRun) {
    return okResult(GROWTH_EXPERIMENT_STOP_SPEC.id, {
      dry_run: true,
      app_id: appId,
      env,
      experiment_id: expId,
      ...payload,
    })
  }

  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(
      conn,
      'POST',
      projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/stop`),
      payload,
    )
    return okResult(GROWTH_EXPERIMENT_STOP_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}
