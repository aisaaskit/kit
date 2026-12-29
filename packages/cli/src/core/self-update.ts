import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES, type ExitCode } from '@aisaaskit/contracts'
import { CLI_VERSION } from './constants.js'
import { CLI_POLICY_BYPASS_COMMANDS } from './update-notifier.js'

export type SelfUpdateSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => SpawnSyncReturns<string | Buffer>

const DEFAULT_MANUAL_UPGRADE_HINT =
  'Run manually: `npm install -g aisaaskit@latest && aisaaskit skill install --global --agent all --skip-conflicting`'

function resolveCandidateRealPath(candidate: string): string {
  try {
    return realpathSync(candidate)
  } catch {
    return resolve(candidate)
  }
}

/**
 * Detect whether the CLI is running directly from a local AISaaS monorepo source checkout
 * (e.g. `<repo>/packages/cli/(src|dist)/...` with sibling `packages/kit/package.json`).
 * Local source checkouts must NEVER run `npm install -g` over dev code.
 */
export function isSourceCheckoutRuntime(entryFilePath?: string): boolean {
  const candidates: string[] = []
  if (entryFilePath) {
    candidates.push(entryFilePath)
  } else {
    try {
      candidates.push(fileURLToPath(import.meta.url))
    } catch {
      // ignore
    }
    if (typeof process.argv[1] === 'string' && process.argv[1].trim().length > 0) {
      candidates.push(process.argv[1])
    }
  }

  for (const raw of candidates) {
    const abs = resolveCandidateRealPath(raw).replace(/\\/g, '/')
    const match = /^(.*)\/packages\/cli\/(?:src|dist)(?:\/.*)?$/.exec(abs)
    if (match?.[1]) {
      const repoRoot = match[1]
      if (existsSync(join(repoRoot, 'packages', 'kit', 'package.json'))) {
        return true
      }
    }
  }
  return false
}

export interface AutoSelfUpdateEligibility {
  eligible: boolean
  reason?: string
}

export function evaluateAutoSelfUpdateEligibility(opts?: {
  env?: NodeJS.ProcessEnv
  entryFilePath?: string
  commandId?: string
}): AutoSelfUpdateEligibility {
  const env = opts?.env ?? process.env
  if (env.AISAAS_SELF_UPDATED === '1') {
    return { eligible: false, reason: 'already_self_updated_guard' }
  }
  if (env.AISAAS_NO_AUTO_UPDATE === '1') {
    return { eligible: false, reason: 'disabled_by_env' }
  }
  if (env.CI === 'true' || env.CI === '1') {
    return { eligible: false, reason: 'ci_environment' }
  }
  if (opts?.commandId && CLI_POLICY_BYPASS_COMMANDS.has(opts.commandId)) {
    return { eligible: false, reason: 'bypass_command' }
  }
  if (isSourceCheckoutRuntime(opts?.entryFilePath)) {
    return { eligible: false, reason: 'source_checkout_runtime' }
  }
  return { eligible: true }
}

export interface SelfUpdateResult {
  ok: boolean
  dry_run: boolean
  current_version: string
  upgraded: boolean
  skills_synced: boolean
  skip_skills: boolean
  commands_planned: string[]
  npm_exit_code: number | null
  skills_exit_code: number | null
  error?: string
  manual_hint: string
}

export function performSelfUpdate(opts?: {
  skipSkills?: boolean
  dryRun?: boolean
  env?: NodeJS.ProcessEnv
  cwd?: string
  spawnFn?: SelfUpdateSpawnFn
  stderr?: (line: string) => void
  npmBin?: string
  cliBin?: string
}): SelfUpdateResult {
  const skipSkills = Boolean(opts?.skipSkills)
  const dryRun = Boolean(opts?.dryRun)
  const env = opts?.env ?? process.env
  const cwd = opts?.cwd ?? process.cwd()
  const spawnFn: SelfUpdateSpawnFn = opts?.spawnFn ?? spawnSync
  const npmBin = opts?.npmBin ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm')
  const cliBin = opts?.cliBin ?? (process.platform === 'win32' ? 'aisaaskit.cmd' : 'aisaaskit')

  const npmArgs = ['install', '-g', 'aisaaskit@latest']
  const skillArgs = ['skill', 'install', '--global', '--agent', 'all', '--skip-conflicting', '--json']
  const commandsPlanned = [
    `${npmBin} ${npmArgs.join(' ')}`,
    ...(skipSkills ? [] : [`${cliBin} ${skillArgs.join(' ')}`]),
  ]

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      current_version: CLI_VERSION,
      upgraded: false,
      skills_synced: false,
      skip_skills: skipSkills,
      commands_planned: commandsPlanned,
      npm_exit_code: null,
      skills_exit_code: null,
      manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
    }
  }

  const npmRes = spawnFn(npmBin, npmArgs, {
    cwd,
    env: { ...env, AISAAS_SELF_UPDATED: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
  })
  const npmExit = npmRes.status ?? (npmRes.error ? 1 : 0)
  if (npmRes.error || npmExit !== 0) {
    const errText =
      npmRes.error?.message ||
      String(npmRes.stderr ?? npmRes.stdout ?? '').trim() ||
      `npm exited with code ${npmExit}`
    return {
      ok: false,
      dry_run: false,
      current_version: CLI_VERSION,
      upgraded: false,
      skills_synced: false,
      skip_skills: skipSkills,
      commands_planned: commandsPlanned,
      npm_exit_code: npmExit,
      skills_exit_code: null,
      error: `Failed to install aisaaskit@latest: ${errText}`,
      manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
    }
  }

  if (skipSkills) {
    return {
      ok: true,
      dry_run: false,
      current_version: CLI_VERSION,
      upgraded: true,
      skills_synced: false,
      skip_skills: true,
      commands_planned: commandsPlanned,
      npm_exit_code: 0,
      skills_exit_code: null,
      manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
    }
  }

  const skillRes = spawnFn(cliBin, skillArgs, {
    cwd,
    env: {
      ...env,
      AISAAS_SELF_UPDATED: '1',
      AISAAS_NO_UPDATE_CHECK: '1',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  })
  const skillExit = skillRes.status ?? (skillRes.error ? 1 : 0)
  if (skillRes.error || skillExit !== 0) {
    const errText =
      skillRes.error?.message ||
      String(skillRes.stderr ?? skillRes.stdout ?? '').trim() ||
      `skill install exited with code ${skillExit}`
    opts?.stderr?.(`[aisaaskit] Upgraded CLI, but skill sync reported a warning: ${errText}`)
    return {
      ok: false,
      dry_run: false,
      current_version: CLI_VERSION,
      upgraded: true,
      skills_synced: false,
      skip_skills: false,
      commands_planned: commandsPlanned,
      npm_exit_code: 0,
      skills_exit_code: skillExit,
      error: `Upgraded CLI, but global skill sync failed: ${errText}`,
      manual_hint: 'Run `aisaaskit skill install --global --agent all --skip-conflicting` to finish syncing skills without overwriting local edits.',
    }
  }

  return {
    ok: true,
    dry_run: false,
    current_version: CLI_VERSION,
    upgraded: true,
    skills_synced: true,
    skip_skills: false,
    commands_planned: commandsPlanned,
    npm_exit_code: 0,
    skills_exit_code: 0,
    manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
  }
}

export interface AutoSelfUpdateRerunOutcome {
  attempted: boolean
  ok: boolean
  exempt_reason?: string
  rerun_exit_code?: ExitCode
  update_result?: SelfUpdateResult
  error?: string
  manual_hint: string
}

export function attemptAutoSelfUpdateAndRerun(opts: {
  rawArgv: readonly string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  entryFilePath?: string
  commandId?: string
  reason?: string
  spawnFn?: SelfUpdateSpawnFn
  stderr?: (line: string) => void
  cliBin?: string
}): AutoSelfUpdateRerunOutcome {
  const eligibility = evaluateAutoSelfUpdateEligibility({
    env: opts.env,
    entryFilePath: opts.entryFilePath,
    commandId: opts.commandId,
  })
  if (!eligibility.eligible) {
    return {
      attempted: false,
      ok: false,
      exempt_reason: eligibility.reason,
      manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
    }
  }

  const stderr = opts.stderr ?? ((line: string) => process.stderr.write(line + '\n'))
  stderr(
    `[aisaaskit] ${opts.reason ?? `CLI v${CLI_VERSION} is below minimum required policy version.`} Auto-upgrading global CLI & syncing skills...`,
  )

  const updateRes = performSelfUpdate({
    skipSkills: false,
    dryRun: false,
    env: opts.env,
    cwd: opts.cwd,
    spawnFn: opts.spawnFn,
    stderr,
    cliBin: opts.cliBin,
  })

  if (!updateRes.ok) {
    stderr(`[aisaaskit] Auto-upgrade failed: ${updateRes.error ?? 'unknown error'}`)
    stderr(`[aisaaskit] ${updateRes.manual_hint}`)
    return {
      attempted: true,
      ok: false,
      update_result: updateRes,
      error: updateRes.error,
      manual_hint: updateRes.manual_hint,
    }
  }

  stderr('[aisaaskit] Upgrade & skill sync complete. Re-running command...')
  const spawnFn: SelfUpdateSpawnFn = opts.spawnFn ?? spawnSync
  const cliBin = opts.cliBin ?? (process.platform === 'win32' ? 'aisaaskit.cmd' : 'aisaaskit')
  const rerunRes = spawnFn(cliBin, [...opts.rawArgv], {
    cwd: opts.cwd,
    env: {
      ...(opts.env ?? process.env),
      AISAAS_SELF_UPDATED: '1',
    },
    stdio: 'inherit',
  })

  const rawCode = rerunRes.status ?? (rerunRes.error ? EXIT_CODES.EXECUTION_FAILED : EXIT_CODES.OK)
  const boundedCode = (
    rawCode >= 0 && rawCode <= 9 ? rawCode : EXIT_CODES.EXECUTION_FAILED
  ) as ExitCode
  return {
    attempted: true,
    ok: !rerunRes.error,
    rerun_exit_code: boundedCode,
    update_result: updateRes,
    ...(rerunRes.error ? { error: rerunRes.error.message } : {}),
    manual_hint: DEFAULT_MANUAL_UPGRADE_HINT,
  }
}
