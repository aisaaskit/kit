import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseYaml } from '../../../core/yaml.js'

export interface ActiveExperimentScope {
  id: string
  target_page: string
  target_pages?: string[]
  frozen_paths?: string[]
  status?: string
  ends_at?: string | null
}

export interface ExperimentScopeConflict {
  experiment_id: string
  target_page: string
  matched_files: string[]
}

export interface ExperimentLedgerParseError {
  file: string
  message: string
}

export interface ActiveExperimentScopeGuardResult {
  id: 'deploy.active_experiment_scope_guard'
  passed: boolean
  scope_safe: boolean
  overridden: boolean
  active_experiments_count: number
  changed_files: string[]
  conflicts: ExperimentScopeConflict[]
  parse_errors?: ExperimentLedgerParseError[]
  code?: 'ACTIVE_EXPERIMENT_SCOPE_CONFLICT' | 'EXPERIMENT_LEDGER_CORRUPT'
  message: string
  hint?: string
}

const BACKEND_OR_INFRA_PATH_RE =
  /^(?:server\/|worker\/(?!public\/)|migrations\/|database\/|scripts\/|\.github\/|\.aisaas\/|wrangler\.[^/]+$|package\.json$|pnpm-lock\.yaml$|package-lock\.json$|aisaas\.lock$|tsconfig[^/]*\.json$)/i

function normalizeRepoRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+$/, '')
}

/**
 * Linear-bounded wildcard matcher (`*` matches any sequence of characters).
 * Collapses consecutive `*` so pathological inputs like `a*a*a*...*b` never trigger regex ReDoS.
 */
function matchWildcardLinear(text: string, rawPattern: string): boolean {
  const pattern = rawPattern.replace(/\*+/g, '*')
  let ti = 0
  let pi = 0
  let starIdx = -1
  let matchIdx = 0

  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti += 1
      pi += 1
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi
      matchIdx = ti
      pi += 1
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx += 1
      ti = matchIdx
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1
  }
  return pi === pattern.length
}

function isPureBackendOrInfraFile(relPath: string): boolean {
  const norm = normalizeRepoRelPath(relPath)
  return BACKEND_OR_INFRA_PATH_RE.test(norm)
}

function normalizeTargetPage(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed === '/') return '/'
  const noOrigin = trimmed.replace(/^https?:\/\/[^/]+/, '')
  const noQuery = noOrigin.split(/[?#]/)[0] ?? '/'
  const withSlash = noQuery.startsWith('/') ? noQuery : `/${noQuery}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : '/'
}

function fileTouchesTargetPage(
  relPath: string,
  targetPage: string,
  frozenPaths?: readonly string[],
): boolean {
  const norm = normalizeRepoRelPath(relPath)
  const lower = norm.toLowerCase()

  if (frozenPaths && frozenPaths.length > 0) {
    for (const pattern of frozenPaths) {
      const p = normalizeRepoRelPath(pattern).toLowerCase()
      if (!p) continue
      if (p.includes('*')) {
        if (matchWildcardLinear(lower, p)) return true
      } else if (lower === p || lower.startsWith(`${p}/`)) {
        return true
      }
    }
  }

  // Pure backend/infra files never conflict with frontend experiment landing pages
  if (isPureBackendOrInfraFile(norm)) {
    return false
  }

  if (!targetPage.trim()) {
    return false
  }

  const page = normalizeTargetPage(targetPage)
  if (page === '/') {
    return (
      /(?:^|\/)(?:index\.html|index\.[jt]sx?|index\.astro|home(?:page)?\.[jt]sx?|landing(?:page)?\.[jt]sx?|app\.[jt]sx?|hero[^/]*\.[jt]sx?)$/i.test(
        lower,
      ) ||
      /^web\/src\/(?:pages\/index|pages\/home|app\.[jt]sx?)/i.test(lower) ||
      /^site\/(?:index\.html|src\/pages\/index)/i.test(lower)
    )
  }

  const segments = page.split('/').filter(Boolean)
  const slug = segments[segments.length - 1] ?? ''
  const compactSlug = slug.replace(/[-_]/g, '')
  if (!slug) return false

  return (
    lower.includes(`/${slug}`) ||
    lower.startsWith(`${slug}/`) ||
    (compactSlug.length >= 4 && lower.replace(/[-_]/g, '').includes(compactSlug))
  )
}

export function loadLocalActiveExperimentsWithDiagnostics(
  projectDir: string,
  nowMs = Date.now(),
): {
  experiments: ActiveExperimentScope[]
  parseErrors: ExperimentLedgerParseError[]
} {
  const dir = resolve(projectDir)
  const out: ActiveExperimentScope[] = []
  const parseErrors: ExperimentLedgerParseError[] = []
  const seen = new Set<string>()

  const pushIfActive = (raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const rec = raw as Record<string, unknown>
    const status = String(rec.status ?? 'running').trim().toLowerCase()
    if (!['running', 'active', 'observing'].includes(status)) return
    let endsAt =
      typeof rec.ends_at === 'string' && rec.ends_at.trim()
        ? rec.ends_at.trim()
        : typeof rec.eval_after === 'string' && rec.eval_after.trim()
          ? rec.eval_after.trim()
          : null
    if (!endsAt && typeof rec.started_at === 'string' && typeof rec.window_days === 'number' && Number.isFinite(rec.window_days)) {
      const startedMs = Date.parse(rec.started_at)
      if (Number.isFinite(startedMs)) {
        endsAt = new Date(startedMs + rec.window_days * 86_400_000).toISOString()
      }
    }
    if (endsAt) {
      const endMs = Date.parse(endsAt)
      if (Number.isFinite(endMs) && endMs <= nowMs) return
    }
    const id = String(rec.id ?? rec.experiment_id ?? '').trim()
    const frozenPaths = Array.isArray(rec.frozen_paths)
      ? rec.frozen_paths.map((p) => String(p).trim()).filter(Boolean)
      : []
    const targetPages = Array.isArray(rec.target_pages)
      ? rec.target_pages.map((p) => String(p).trim()).filter(Boolean)
      : []
    const rawTargetPage =
      typeof rec.target_page === 'string' && rec.target_page.trim()
        ? rec.target_page.trim()
        : targetPages[0] ?? ''
    // Accept experiments with explicit target_page/target_pages OR explicit frozen_paths;
    // if neither is set on an active ledger experiment, default target_page to '/' so it is not silently ignored.
    const targetPage = rawTargetPage || (frozenPaths.length > 0 ? '' : '/')
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({
      id,
      target_page: targetPage,
      ...(targetPages.length > 0 ? { target_pages: targetPages } : {}),
      ...(frozenPaths.length > 0 ? { frozen_paths: frozenPaths } : {}),
      status,
      ends_at: endsAt,
    })
  }

  // Primary source: .aisaas/state/growth-ledger.json (synced by `growth experiment create/log`)
  // Fallback legacy paths: .aisaas/experiments.json, .aisaas/state/experiments.json
  for (const rel of [
    '.aisaas/state/growth-ledger.json',
    '.aisaas/experiments.json',
    '.aisaas/state/experiments.json',
  ]) {
    const abs = resolve(dir, rel)
    if (!existsSync(abs)) continue
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushIfActive(item)
      } else if (parsed && typeof parsed === 'object') {
        const expField = (parsed as { experiments?: unknown }).experiments
        if (expField !== undefined && !Array.isArray(expField)) {
          parseErrors.push({
            file: rel,
            message: `Invalid experiments field in ${rel}: expected an array.`,
          })
          continue
        }
        for (const item of (expField ?? []) as unknown[]) pushIfActive(item)
      } else {
        parseErrors.push({
          file: rel,
          message: `Invalid JSON root in ${rel}: expected an object or array.`,
        })
      }
    } catch (err) {
      parseErrors.push({
        file: rel,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const prof = parseYaml(readFileSync(profilePath, 'utf8'))
      const list = Array.isArray(prof.active_experiments)
        ? prof.active_experiments
        : Array.isArray(prof.experiments)
          ? prof.experiments
          : []
      for (const item of list) pushIfActive(item)
    } catch {
      // ignore malformed profile yaml
    }
  }

  return { experiments: out, parseErrors }
}

export function loadLocalActiveExperiments(
  projectDir: string,
  nowMs = Date.now(),
): ActiveExperimentScope[] {
  return loadLocalActiveExperimentsWithDiagnostics(projectDir, nowMs).experiments
}

export function collectGitChangedFilesForScopeGuard(projectDir: string): string[] {
  const dir = resolve(projectDir)
  const runGit = (args: string[]): string[] => {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
    if (res.error || res.status !== 0) return []
    return (res.stdout ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  }

  const files = new Set<string>()
  for (const f of runGit(['diff', '--name-only', 'HEAD'])) files.add(f)
  for (const f of runGit(['diff', '--cached', '--name-only'])) files.add(f)
  if (files.size === 0) {
    // Clean HEAD: inspect diff against origin/main (or fallback HEAD~1..HEAD)
    const vsOrigin = runGit(['diff', '--name-only', 'origin/main...HEAD'])
    if (vsOrigin.length > 0) {
      for (const f of vsOrigin) files.add(f)
    } else {
      for (const f of runGit(['diff', '--name-only', 'HEAD~1..HEAD'])) files.add(f)
    }
  }
  return Array.from(files).sort()
}

/**
 * Scope-Aware active experiment deployment guard:
 * - Compares `git diff --name-only` against active experiment `target_page` / `frozen_paths`.
 * - Pure backend/infra changes with zero overlap with frozen routes pass with `scope_safe: true`.
 * - Changes touching a frozen experiment route hard-block unless `--override-experiment-guard` is passed.
 */
export function evaluateActiveExperimentScopeGuard(
  projectDir: string,
  opts: {
    override?: boolean
    activeExperiments?: readonly ActiveExperimentScope[]
    changedFiles?: readonly string[]
    nowMs?: number
  } = {},
): ActiveExperimentScopeGuardResult {
  let experiments: ActiveExperimentScope[]
  let parseErrors: ExperimentLedgerParseError[] = []
  if (opts.activeExperiments) {
    experiments = [...opts.activeExperiments]
  } else {
    const loaded = loadLocalActiveExperimentsWithDiagnostics(projectDir, opts.nowMs)
    experiments = loaded.experiments
    parseErrors = loaded.parseErrors
  }

  if (parseErrors.length > 0) {
    const changedFiles = opts.changedFiles
      ? [...opts.changedFiles]
      : collectGitChangedFilesForScopeGuard(projectDir)
    const errSummary = parseErrors.map((e) => `${e.file}: ${e.message}`).join('; ')
    if (opts.override) {
      return {
        id: 'deploy.active_experiment_scope_guard',
        passed: true,
        scope_safe: false,
        overridden: true,
        active_experiments_count: experiments.length,
        changed_files: changedFiles,
        conflicts: [],
        parse_errors: parseErrors,
        code: 'EXPERIMENT_LEDGER_CORRUPT',
        message: `Warning (--override-experiment-guard): corrupt experiment ledger file(s) ignored: ${errSummary}.`,
      }
    }
    return {
      id: 'deploy.active_experiment_scope_guard',
      passed: false,
      scope_safe: false,
      overridden: false,
      active_experiments_count: experiments.length,
      changed_files: changedFiles,
      conflicts: [],
      parse_errors: parseErrors,
      code: 'EXPERIMENT_LEDGER_CORRUPT',
      message: `Deploy blocked (fail-closed): corrupt experiment ledger file(s) detected: ${errSummary}.`,
      hint: 'Repair the corrupt JSON in .aisaas/state/growth-ledger.json (or legacy experiments JSON) or pass --override-experiment-guard to intentionally override.',
    }
  }

  if (experiments.length === 0) {
    return {
      id: 'deploy.active_experiment_scope_guard',
      passed: true,
      scope_safe: true,
      overridden: false,
      active_experiments_count: 0,
      changed_files: opts.changedFiles ? [...opts.changedFiles] : [],
      conflicts: [],
      message: 'No active experiments declared; deploy scope is clear (scope_safe: true).',
    }
  }

  const changedFiles = opts.changedFiles
    ? [...opts.changedFiles]
    : collectGitChangedFilesForScopeGuard(projectDir)

  const conflicts: ExperimentScopeConflict[] = []
  for (const exp of experiments) {
    const pages = exp.target_pages?.length ? exp.target_pages : [exp.target_page]
    const matched = changedFiles.filter((file) =>
      pages.some((p) => fileTouchesTargetPage(file, p, exp.frozen_paths)),
    )
    if (matched.length > 0) {
      const scopeLabel =
        exp.frozen_paths && exp.frozen_paths.length > 0
          ? [pages.filter(Boolean).join(', '), `frozen_paths:[${exp.frozen_paths.join(', ')}]`]
              .filter(Boolean)
              .join(' ')
          : pages.filter(Boolean).join(', ') || '/'
      conflicts.push({
        experiment_id: exp.id,
        target_page: scopeLabel,
        matched_files: matched,
      })
    }
  }

  if (conflicts.length === 0) {
    return {
      id: 'deploy.active_experiment_scope_guard',
      passed: true,
      scope_safe: true,
      overridden: false,
      active_experiments_count: experiments.length,
      changed_files: changedFiles,
      conflicts: [],
      message: `Deploy touches zero frozen experiment routes across ${experiments.length} active experiment(s) (scope_safe: true).`,
    }
  }

  const summary = conflicts
    .map((c) => `${c.experiment_id} (${c.target_page}) <- [${c.matched_files.join(', ')}]`)
    .join('; ')

  if (opts.override) {
    return {
      id: 'deploy.active_experiment_scope_guard',
      passed: true,
      scope_safe: false,
      overridden: true,
      active_experiments_count: experiments.length,
      changed_files: changedFiles,
      conflicts,
      code: 'ACTIVE_EXPERIMENT_SCOPE_CONFLICT',
      message: `Warning (--override-experiment-guard): deploying changes that touch active experiment route(s): ${summary}.`,
    }
  }

  return {
    id: 'deploy.active_experiment_scope_guard',
    passed: false,
    scope_safe: false,
    overridden: false,
    active_experiments_count: experiments.length,
    changed_files: changedFiles,
    conflicts,
    code: 'ACTIVE_EXPERIMENT_SCOPE_CONFLICT',
    message: `Deploy blocked by active experiment scope guard: changes touch frozen experiment route(s): ${summary}.`,
    hint: 'Keep changes within backend/non-experiment files (scope_safe: true), wait for the experiment window to finish, or pass --override-experiment-guard to intentionally override.',
  }
}
