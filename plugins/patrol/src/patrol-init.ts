import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { AutonomyLevel, TargetEnv } from '@aisaaskit/contracts'
import {
  DEFAULT_AGY_MODEL,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  isExecutableBinaryAvailable,
  resolveWritableWorktreeBaseDir,
  type CodingCliHarness,
} from './cli-daemon.js'
import {
  DashboardHttpClient,
  DashboardHttpError,
  loadDashboardConfig,
} from './dashboard-http-client.js'

export const PATROL_INIT_HARNESS_PROBE_ORDER: readonly CodingCliHarness[] = [
  'claude',
  'codex',
  'agy',
]

export const DEFAULT_PATROL_AUTONOMY: 'A1' | 'A2' | 'A3' = 'A2'

export interface BinaryProbeInfo {
  name: string
  available: boolean
  required: boolean
  purpose: string
  install_hint: string
  version?: string
}

export interface CodingCliProbeInfo {
  harness: CodingCliHarness
  binary: string
  display_name: string
  default_model: string
  available: boolean
  install_hint: string
}

export interface PatrolEnvironmentProbe {
  platform: NodeJS.Platform
  node_version: string
  node_version_ok: boolean
  coding_clis: CodingCliProbeInfo[]
  detected_harnesses: CodingCliHarness[]
  recommended_harness: CodingCliHarness | null
  toolchain: BinaryProbeInfo[]
  missing_required: BinaryProbeInfo[]
  missing_optional: BinaryProbeInfo[]
  ready_for_pr_repair: boolean
}

export interface PatrolConsoleCheckResult {
  configured: boolean
  authenticated: boolean
  url: string | null
  workspace_id: string | null
  source: string | null
  ping_status: 'ok' | 'skipped' | 'not_logged_in' | 'unauthorized' | 'unreachable'
  latency_ms?: number
  agents_online?: number
  dispatchable_items?: number | null
  message: string
  remediation?: string
}

export interface PatrolHostingSnippets {
  systemd_unit: string
  docker_compose: string
}

export interface PatrolInitResult {
  command_id: 'ops.patrol.init'
  ok: boolean
  dry_run: boolean
  interactive: boolean
  runner_id: string
  harness: CodingCliHarness
  harness_available: boolean
  autonomy: 'A1' | 'A2' | 'A3'
  env: TargetEnv
  config_path: string
  config_status: 'created' | 'overwritten' | 'exists_skipped' | 'dry_run_preview'
  written: boolean
  environment: PatrolEnvironmentProbe
  console: PatrolConsoleCheckResult
  next_commands: string[]
  hosting_snippets: PatrolHostingSnippets
  yaml_preview?: string
}

export interface PatrolInitOptions {
  cwd?: string
  envVars?: NodeJS.ProcessEnv
  harness?: string
  autonomy?: string
  configPath?: string
  runnerId?: string
  targetEnv?: TargetEnv | string
  yes?: boolean
  force?: boolean
  dryRun?: boolean
  skipPing?: boolean
  interactive?: boolean
  baseUrl?: string
  token?: string
  workspaceId?: string
  contextName?: string
  envFilePath?: string
  allowInsecureHttp?: boolean
  /** Injectable binary availability check for deterministic tests. */
  binaryExistsFn?: (binary: string, envVars: NodeJS.ProcessEnv) => boolean
  /** Injectable hostname override for deterministic tests. */
  hostnameFn?: () => string
  /** Injectable Node version string (e.g. 'v22.14.0') for tests. */
  nodeVersion?: string
  /** Injectable prompt function for testing interactive wizard flows. */
  promptFn?: (question: string, defaultValue: string) => Promise<string>
  /** Injectable ping function for testing Console connectivity checks. */
  pingFn?: (client: DashboardHttpClient) => Promise<{
    agents_online?: number
    dispatchable_items?: number | null
  }>
}

export function resolvePatrolInitHomeDir(envVars: NodeJS.ProcessEnv = process.env): string {
  return envVars.AISAAS_HOME_DIR?.trim() || envVars.HOME?.trim() || homedir()
}

export function expandHomeInPath(rawPath: string, envVars: NodeJS.ProcessEnv = process.env): string {
  const trimmed = rawPath.trim()
  const home = resolvePatrolInitHomeDir(envVars)
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return trimmed
}

export function resolveDefaultAgentsConfigPath(envVars: NodeJS.ProcessEnv = process.env): string {
  const explicitConfigDir = envVars.AISAAS_CONFIG_DIR?.trim()
  if (explicitConfigDir) {
    return join(expandHomeInPath(explicitConfigDir, envVars), 'agents.yaml')
  }
  return join(resolvePatrolInitHomeDir(envVars), '.config', 'aisaas', 'agents.yaml')
}

export const RUNNER_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/

export function buildDefaultRunnerId(hostName: string = hostname()): string {
  const cleaned = hostName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `patrol-${cleaned || 'local'}`
}

export function normalizeRunnerIdInput(
  raw: string | undefined,
  fallbackHostName: string = hostname(),
): string {
  if (raw === undefined || !raw.trim()) {
    return buildDefaultRunnerId(fallbackHostName)
  }
  const trimmed = raw.trim()
  if (!RUNNER_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid --runner-id '${raw}'. Must match /^[a-zA-Z0-9._-]{1,64}$/ (alphanumeric, '.', '_', '-' only, max 64 chars).`,
    )
  }
  return trimmed
}

function isNodeVersionSupported(rawVersion: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(rawVersion.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 22 || (major === 22 && minor >= 5)
}

export function probePatrolEnvironment(opts?: {
  envVars?: NodeJS.ProcessEnv
  binaryExistsFn?: (binary: string, envVars: NodeJS.ProcessEnv) => boolean
  nodeVersion?: string
}): PatrolEnvironmentProbe {
  const envVars = opts?.envVars ?? process.env
  const checkBin = opts?.binaryExistsFn ?? isExecutableBinaryAvailable
  const nodeVersion = opts?.nodeVersion ?? process.version
  const nodeVersionOk = isNodeVersionSupported(nodeVersion)

  const cliSpecs: Array<{
    harness: CodingCliHarness
    binary: string
    display_name: string
    default_model: string
    install_hint: string
  }> = [
    {
      harness: 'claude',
      binary: 'claude',
      display_name: 'Claude Code CLI',
      default_model: DEFAULT_CLAUDE_MODEL,
      install_hint: 'npm install -g @anthropic-ai/claude-code',
    },
    {
      harness: 'codex',
      binary: 'codex',
      display_name: 'OpenAI Codex CLI',
      default_model: DEFAULT_CODEX_MODEL,
      install_hint: 'npm install -g @openai/codex',
    },
    {
      harness: 'agy',
      binary: 'agy',
      display_name: 'Antigravity CLI',
      default_model: DEFAULT_AGY_MODEL,
      install_hint: 'See https://aisaaskit.app/docs/patrol for CLI setup',
    },
  ]

  const codingClis: CodingCliProbeInfo[] = cliSpecs.map((spec) => ({
    ...spec,
    available: checkBin(spec.binary, envVars),
  }))

  const detectedHarnesses = PATROL_INIT_HARNESS_PROBE_ORDER.filter((h) =>
    codingClis.some((c) => c.harness === h && c.available),
  )

  const toolchainSpecs: Array<{
    name: string
    required: boolean
    purpose: string
    install_hint: string
  }> = [
    {
      name: 'git',
      required: true,
      purpose: 'Isolated worktrees and PR repair branches',
      install_hint:
        process.platform === 'darwin'
          ? 'xcode-select --install  # or: brew install git'
          : 'sudo apt-get update && sudo apt-get install -y git',
    },
    {
      name: 'node',
      required: true,
      purpose: 'Node.js >= 22.5 runtime for Patrol daemon & SQLite state store',
      install_hint: 'nvm install 22  # or download Node 22+ from https://nodejs.org',
    },
    {
      name: 'pnpm',
      required: false,
      purpose: 'Fast workspace installs & verification scripts inside repaired repos',
      install_hint: 'corepack enable && corepack prepare pnpm@latest --activate',
    },
    {
      name: 'gh',
      required: false,
      purpose: 'Optional GitHub CLI fallback (not needed when Console GitHub App is connected)',
      install_hint:
        process.platform === 'darwin'
          ? 'brew install gh'
          : 'sudo apt-get install -y gh  # or see https://cli.github.com',
    },
  ]

  const toolchain: BinaryProbeInfo[] = toolchainSpecs.map((spec) => {
    const binFound = checkBin(spec.name, envVars)
    const available = spec.name === 'node' ? binFound && nodeVersionOk : binFound
    return {
      ...spec,
      available,
      ...(spec.name === 'node' ? { version: nodeVersion } : {}),
    }
  })

  const missingRequired = toolchain.filter((t) => t.required && !t.available)
  const missingOptional = toolchain.filter((t) => !t.required && !t.available)

  return {
    platform: process.platform,
    node_version: nodeVersion,
    node_version_ok: nodeVersionOk,
    coding_clis: codingClis,
    detected_harnesses: detectedHarnesses,
    recommended_harness: detectedHarnesses[0] ?? null,
    toolchain,
    missing_required: missingRequired,
    missing_optional: missingOptional,
    ready_for_pr_repair: detectedHarnesses.length > 0 && missingRequired.length === 0,
  }
}

export function normalizeHarnessInput(
  raw: string | undefined,
  recommended: CodingCliHarness | null,
): CodingCliHarness {
  if (!raw || !raw.trim() || raw.trim().toLowerCase() === 'auto') {
    return recommended ?? 'claude'
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'claude' || normalized === 'codex' || normalized === 'agy') {
    return normalized
  }
  throw new Error(
    `Invalid --harness '${raw}'. Expected one of: auto, claude, codex, agy.`,
  )
}

export function normalizeAutonomyInput(raw: string | undefined): 'A1' | 'A2' | 'A3' {
  if (!raw || !raw.trim()) return DEFAULT_PATROL_AUTONOMY
  const normalized = raw.trim().toUpperCase()
  if (normalized === 'A1' || normalized === 'A2' || normalized === 'A3') {
    return normalized
  }
  throw new Error(
    `Invalid --autonomy '${raw}'. Expected A1 (read-only), A2 (PR-only, recommended), or A3 (controlled deploy).`,
  )
}

function defaultModelForHarness(harness: CodingCliHarness): {
  profileId: string
  provider: string
  modelFamily: string
  modelVersion: string
  credentialRef: string
  reasoningTier: 'standard' | 'strong'
} {
  if (harness === 'codex') {
    return {
      profileId: 'codex-default',
      provider: 'openai',
      modelFamily: 'openai',
      modelVersion: DEFAULT_CODEX_MODEL,
      credentialRef: 'env:CODEX_CLI_AUTH',
      reasoningTier: 'strong',
    }
  }
  if (harness === 'agy') {
    return {
      profileId: 'agy-default',
      provider: 'google',
      modelFamily: 'gemini',
      modelVersion: DEFAULT_AGY_MODEL,
      credentialRef: 'env:AGY_CLI_AUTH',
      reasoningTier: 'standard',
    }
  }
  return {
    profileId: 'claude-sonnet',
    provider: 'anthropic',
    modelFamily: 'claude',
    modelVersion: DEFAULT_CLAUDE_MODEL,
    credentialRef: 'env:CLAUDE_CLI_AUTH',
    reasoningTier: 'strong',
  }
}

export function renderAgentsYaml(params: {
  runnerId: string
  harness: CodingCliHarness
  autonomy: 'A1' | 'A2' | 'A3'
  host?: string
  worktreeRoot?: string
}): string {
  const runnerId = normalizeRunnerIdInput(params.runnerId)
  const model = defaultModelForHarness(params.harness)
  const quotaGroupId = `qg-${runnerId}`
  const agentId = `${params.harness}-worker-1`
  const host = (params.host ?? hostname()).trim() || 'localhost'
  const worktreeRoot = params.worktreeRoot ?? resolveWritableWorktreeBaseDir()
  const secondaryHarness: CodingCliHarness = params.harness === 'claude' ? 'codex' : 'claude'
  const secondaryModel = defaultModelForHarness(secondaryHarness)

  return [
    '# AISaaS Patrol Runner Configuration (generated by `aisaaskit patrol init`)',
    '#',
    '# Mode: Single-node BYO Runner (Pro Indie / MIT Open Core — 0 credits)',
    `# Default autonomy: ${params.autonomy} (${
      params.autonomy === 'A1'
        ? 'read-only diagnostics & reports'
        : params.autonomy === 'A3'
          ? 'controlled deploy with 2PC verification gates'
          : 'autonomous bug repair & GitHub PR delivery; never auto-deploys to production'
    })`,
    '# Docs: https://aisaaskit.app/docs/patrol',
    '',
    `runner_id: ${runnerId}`,
    `host: ${host}`,
    'runtime: workspace-cli',
    `worktree_root: ${worktreeRoot}`,
    'max_parallel: 2',
    `default_autonomy: ${params.autonomy}`,
    `default_executor: ${params.harness}`,
    'delivery_mode: pull_request',
    '',
    'defaults:',
    `  executor: ${params.harness}`,
    `  model: ${model.modelVersion}`,
    '  effort: medium',
    '',
    'model_profiles:',
    `  ${model.profileId}:`,
    `    provider: ${model.provider}`,
    `    model_family: ${model.modelFamily}`,
    `    model_version: ${model.modelVersion}`,
    `    reasoning_tier: ${model.reasoningTier}`,
    '    modalities: [text]',
    '    supports_tools: true',
    '    price_per_1m_in: 0',
    '    price_per_1m_out: 0',
    `  # Studio Fleet example — uncomment a second vendor family for cross-model verification:`,
    `  # ${secondaryModel.profileId}:`,
    `  #   provider: ${secondaryModel.provider}`,
    `  #   model_family: ${secondaryModel.modelFamily}`,
    `  #   model_version: ${secondaryModel.modelVersion}`,
    `  #   reasoning_tier: ${secondaryModel.reasoningTier}`,
    '  #   modalities: [text]',
    '  #   supports_tools: true',
    '  #   price_per_1m_in: 0',
    '  #   price_per_1m_out: 0',
    '',
    'quota_groups:',
    `  ${quotaGroupId}:`,
    '    max_parallel: 2',
    '    budget_usd: 15',
    '',
    'instances:',
    `  - agent_id: ${agentId}`,
    '    runtime: workspace-cli',
    `    model_profile_id: ${model.profileId}`,
    '    roles:',
    '      - inspector',
    '      - diagnostician',
    '      - repairer',
    '      - validator',
    `    quota_group_id: ${quotaGroupId}`,
    '    slots: 1',
    `    credential_ref: ${model.credentialRef}`,
    '    tags:',
    `      - binary:${params.harness}`,
    `      - family:${model.modelFamily}`,
    `      - autonomy:${params.autonomy}`,
    '    allowed_envs:',
    '      - local',
    '      - sandbox',
    '      - production',
    '',
    '  # Studio Fleet multi-node / multi-model failover example:',
    `  # - agent_id: ${secondaryHarness}-verifier-1`,
    '  #   runtime: workspace-cli',
    `  #   model_profile_id: ${secondaryModel.profileId}`,
    '  #   roles:',
    '  #     - validator',
    '  #     - reviewer',
    `  #   quota_group_id: ${quotaGroupId}`,
    '  #   slots: 1',
    `  #   credential_ref: ${secondaryModel.credentialRef}`,
    '  #   tags:',
    `  #     - binary:${secondaryHarness}`,
    `  #     - family:${secondaryModel.modelFamily}`,
    '  #   allowed_envs:',
    '  #     - sandbox',
    '  #     - production',
    '',
  ].join('\n')
}

export function buildHostingSnippets(params: {
  configPath: string
  harness: CodingCliHarness
  autonomy: 'A1' | 'A2' | 'A3'
  env: TargetEnv
  runnerId: string
}): PatrolHostingSnippets {
  const runnerId = normalizeRunnerIdInput(params.runnerId)
  const quotedConfigPath = params.configPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const systemdUnit = [
    '# Save as ~/.config/systemd/user/aisaaskit-patrol.service',
    '# Then run: systemctl --user daemon-reload && systemctl --user enable --now aisaaskit-patrol',
    '[Unit]',
    'Description=AISaaS Kit Autonomous Patrol Runner',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=/usr/bin/env aisaaskit patrol daemon --env ${params.env} --config "${quotedConfigPath}" --executor ${params.harness} --autonomy ${params.autonomy} --delivery-mode pull_request --runner-id ${runnerId} --interval 60`,
    'Restart=on-failure',
    'RestartSec=15',
    'Environment=NODE_ENV=production',
    '',
    '[Install]',
    'WantedBy=default.target',
  ].join('\n')

  const harnessAuthMount =
    params.harness === 'claude'
      ? '      - ${HOME}/.claude:/home/runner/.claude:ro'
      : params.harness === 'codex'
        ? '      - ${HOME}/.codex:/home/runner/.codex:ro'
        : '      - ${HOME}/.gemini:/home/runner/.gemini:ro'

  const dockerCompose = [
    '# docker-compose.patrol.yml',
    'services:',
    '  patrol-runner:',
    '    image: node:22-bookworm-slim',
    '    restart: unless-stopped',
    '    environment:',
    '      HOME: /home/runner',
    '      AISAAS_CONSOLE_URL: ${AISAAS_CONSOLE_URL:-https://console.aisaaskit.app}',
    '      AISAAS_CONSOLE_TOKEN: ${AISAAS_CONSOLE_TOKEN:?Set AISAAS_CONSOLE_TOKEN}',
    '      AISAAS_WORKSPACE: ${AISAAS_WORKSPACE:-}',
    '    volumes:',
    '      - ${HOME}/.config/aisaas:/home/runner/.config/aisaas',
    harnessAuthMount,
    '    command:',
    '      - sh',
    '      - -lc',
    `      - npx -y aisaaskit patrol daemon --env ${params.env} --config /home/runner/.config/aisaas/agents.yaml --executor ${params.harness} --autonomy ${params.autonomy} --delivery-mode pull_request --runner-id ${runnerId} --interval 60`,
  ].join('\n')

  return {
    systemd_unit: systemdUnit,
    docker_compose: dockerCompose,
  }
}

async function checkConsoleConnectivity(opts: {
  envVars: NodeJS.ProcessEnv
  baseUrl?: string
  token?: string
  workspaceId?: string
  contextName?: string
  envFilePath?: string
  targetEnv: TargetEnv
  allowInsecureHttp?: boolean
  skipPing: boolean
  pingFn?: PatrolInitOptions['pingFn']
}): Promise<PatrolConsoleCheckResult> {
  let cfg
  try {
    cfg = loadDashboardConfig({
      baseUrl: opts.baseUrl,
      token: opts.token,
      workspaceId: opts.workspaceId,
      contextName: opts.contextName,
      envFilePath: opts.envFilePath,
      targetEnv: opts.targetEnv,
      env: opts.envVars,
    })
  } catch {
    return {
      configured: false,
      authenticated: false,
      url: null,
      workspace_id: null,
      source: null,
      ping_status: 'not_logged_in',
      message: 'AISaaS Console credentials not found.',
      remediation:
        'Run `aisaaskit login` to authenticate (or set AISAAS_CONSOLE_URL and AISAAS_CONSOLE_TOKEN).',
    }
  }

  if (!cfg.token) {
    return {
      configured: true,
      authenticated: false,
      url: cfg.baseUrl,
      workspace_id: cfg.workspaceId ?? null,
      source: cfg.source,
      ping_status: 'not_logged_in',
      message: `Console URL resolved (${cfg.baseUrl}) but Bearer token is missing.`,
      remediation: 'Run `aisaaskit login` to mint a revocable device token.',
    }
  }

  if (opts.skipPing) {
    return {
      configured: true,
      authenticated: true,
      url: cfg.baseUrl,
      workspace_id: cfg.workspaceId ?? null,
      source: cfg.source,
      ping_status: 'skipped',
      message: `Console credentials resolved from ${cfg.source} (${cfg.baseUrl}); live ping skipped (--skip-ping).`,
    }
  }

  const client = new DashboardHttpClient({
    baseUrl: cfg.baseUrl,
    token: cfg.token,
    workspaceId: cfg.workspaceId,
    allowInsecureHttp: opts.allowInsecureHttp,
    retryDelaysMs: [],
  })

  const startedAt = Date.now()
  try {
    if (opts.pingFn) {
      const custom = await opts.pingFn(client)
      return {
        configured: true,
        authenticated: true,
        url: cfg.baseUrl,
        workspace_id: cfg.workspaceId ?? null,
        source: cfg.source,
        ping_status: 'ok',
        latency_ms: Math.max(1, Date.now() - startedAt),
        ...(custom.agents_online !== undefined ? { agents_online: custom.agents_online } : {}),
        ...(custom.dispatchable_items !== undefined
          ? { dispatchable_items: custom.dispatchable_items }
          : {}),
        message: `Connected to AISaaS Console (${cfg.baseUrl}).`,
      }
    }

    const agentsRes = (await client.requestJson('GET', '/v1/control/agents')) as {
      instances?: Array<{ status?: string }>
    }
    const instances = Array.isArray(agentsRes?.instances) ? agentsRes.instances : []
    const agentsOnline = instances.filter((i) => i?.status === 'online').length

    let dispatchableItems: number | null = null
    try {
      const items = await client.listDispatchableActionItems({
        env: opts.targetEnv,
      })
      dispatchableItems = items.length
    } catch {
      // Optional dry-run queue check: non-fatal if endpoint differs
    }

    return {
      configured: true,
      authenticated: true,
      url: cfg.baseUrl,
      workspace_id: cfg.workspaceId ?? null,
      source: cfg.source,
      ping_status: 'ok',
      latency_ms: Math.max(1, Date.now() - startedAt),
      agents_online: agentsOnline,
      dispatchable_items: dispatchableItems,
      message: `Connected to AISaaS Console (${cfg.baseUrl}, ${agentsOnline} online agent(s)${
        dispatchableItems !== null ? `, ${dispatchableItems} dispatchable item(s)` : ''
      }).`,
    }
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt)
    if (err instanceof DashboardHttpError && err.code === 'UNAUTHORIZED') {
      return {
        configured: true,
        authenticated: false,
        url: cfg.baseUrl,
        workspace_id: cfg.workspaceId ?? null,
        source: cfg.source,
        ping_status: 'unauthorized',
        latency_ms: latencyMs,
        message: `Console rejected credentials at ${cfg.baseUrl} (${err.status ?? 'unauthorized'}).`,
        remediation: 'Run `aisaaskit login` to refresh your Console token.',
      }
    }
    const errMsg = err instanceof Error ? err.message : String(err)
    return {
      configured: true,
      authenticated: false,
      url: cfg.baseUrl,
      workspace_id: cfg.workspaceId ?? null,
      source: cfg.source,
      ping_status: 'unreachable',
      latency_ms: latencyMs,
      message: `Could not reach AISaaS Console at ${cfg.baseUrl}: ${errMsg}`,
      remediation: 'Verify network connectivity and Console URL, or re-run `aisaaskit login`.',
    }
  }
}

async function createTtyPromptFn(): Promise<{
  prompt: (question: string, defaultValue: string) => Promise<string>
  close: () => void
}> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  })
  return {
    prompt: async (question: string, defaultValue: string): Promise<string> => {
      const answer = await rl.question(`${question} [${defaultValue}]: `)
      return answer.trim() || defaultValue
    },
    close: () => rl.close(),
  }
}

export async function runPatrolInit(opts: PatrolInitOptions = {}): Promise<PatrolInitResult> {
  const envVars = opts.envVars ?? process.env
  const cwd = opts.cwd ?? process.cwd()
  const dryRun = Boolean(opts.dryRun)
  const yes = Boolean(opts.yes)
  const force = Boolean(opts.force)
  const skipPing = Boolean(opts.skipPing)

  const targetEnvRaw = (opts.targetEnv ?? 'production').toString().trim().toLowerCase()
  const targetEnv: TargetEnv =
    targetEnvRaw === 'local' || targetEnvRaw === 'sandbox' || targetEnvRaw === 'production'
      ? targetEnvRaw
      : 'production'

  const environment = probePatrolEnvironment({
    envVars,
    binaryExistsFn: opts.binaryExistsFn,
    nodeVersion: opts.nodeVersion,
  })

  const shouldPrompt =
    opts.interactive !== undefined
      ? opts.interactive && !yes && !dryRun
      : Boolean(process.stdin.isTTY && process.stderr.isTTY && !yes && !dryRun)

  let selectedHarness = normalizeHarnessInput(opts.harness, environment.recommended_harness)
  let selectedAutonomy = normalizeAutonomyInput(opts.autonomy)
  let resolvedConfigPath = opts.configPath?.trim()
    ? resolve(cwd, expandHomeInPath(opts.configPath, envVars))
    : resolveDefaultAgentsConfigPath(envVars)
  const hostName = opts.hostnameFn ? opts.hostnameFn() : hostname()
  const runnerId = normalizeRunnerIdInput(opts.runnerId, hostName)
  let allowOverwrite = force

  if (shouldPrompt) {
    const ttySession = opts.promptFn ? null : await createTtyPromptFn()
    const ask = opts.promptFn ?? ttySession!.prompt
    try {
      if (!opts.harness) {
        const harnessAnswer = await ask(
          `Coding Agent CLI harness (${PATROL_INIT_HARNESS_PROBE_ORDER.join('/')})`,
          selectedHarness,
        )
        selectedHarness = normalizeHarnessInput(harnessAnswer, environment.recommended_harness)
      }
      if (!opts.autonomy) {
        const autonomyAnswer = await ask(
          'Autonomy ceiling (A1=read-only, A2=auto-PR [recommended], A3=controlled deploy)',
          selectedAutonomy,
        )
        selectedAutonomy = normalizeAutonomyInput(autonomyAnswer)
      }
      if (!opts.configPath) {
        const pathAnswer = await ask('Config output path', resolvedConfigPath)
        resolvedConfigPath = resolve(cwd, expandHomeInPath(pathAnswer, envVars))
      }
      if (existsSync(resolvedConfigPath) && !allowOverwrite) {
        const overwriteAnswer = await ask(
          `Config already exists at ${resolvedConfigPath}. Overwrite? (y/N)`,
          'N',
        )
        allowOverwrite = /^y(es)?$/i.test(overwriteAnswer.trim())
      }
    } finally {
      ttySession?.close()
    }
  }

  const yamlContent = renderAgentsYaml({
    runnerId,
    harness: selectedHarness,
    autonomy: selectedAutonomy,
    host: hostName,
  })

  const alreadyExists = existsSync(resolvedConfigPath)
  let configStatus: PatrolInitResult['config_status']
  let written = false

  if (dryRun) {
    configStatus = 'dry_run_preview'
  } else if (alreadyExists && !allowOverwrite) {
    configStatus = 'exists_skipped'
  } else {
    mkdirSync(dirname(resolvedConfigPath), { recursive: true, mode: 0o700 })
    writeFileSync(resolvedConfigPath, yamlContent, { encoding: 'utf8', mode: 0o600 })
    written = true
    configStatus = alreadyExists ? 'overwritten' : 'created'
  }

  const consoleCheck = await checkConsoleConnectivity({
    envVars,
    baseUrl: opts.baseUrl,
    token: opts.token,
    workspaceId: opts.workspaceId,
    contextName: opts.contextName,
    envFilePath: opts.envFilePath,
    targetEnv,
    allowInsecureHttp: opts.allowInsecureHttp,
    skipPing,
    pingFn: opts.pingFn,
  })

  const harnessAvailable = environment.detected_harnesses.includes(selectedHarness)
  const nextCommands: string[] = []
  if (!consoleCheck.authenticated && consoleCheck.ping_status !== 'skipped') {
    nextCommands.push('aisaaskit login')
  }
  if (!harnessAvailable) {
    const cliInfo = environment.coding_clis.find((c) => c.harness === selectedHarness)
    if (cliInfo) {
      nextCommands.push(cliInfo.install_hint)
    }
  }
  nextCommands.push(
    `aisaaskit patrol daemon --env ${targetEnv} --once --config ${resolvedConfigPath} --executor ${selectedHarness} --autonomy ${selectedAutonomy} --delivery-mode pull_request --json`,
  )
  nextCommands.push(
    `aisaaskit patrol daemon --env ${targetEnv} --config ${resolvedConfigPath} --executor ${selectedHarness} --autonomy ${selectedAutonomy} --delivery-mode pull_request --interval 60`,
  )

  const hostingSnippets = buildHostingSnippets({
    configPath: resolvedConfigPath,
    harness: selectedHarness,
    autonomy: selectedAutonomy,
    env: targetEnv,
    runnerId,
  })

  const ok = environment.missing_required.length === 0

  return {
    command_id: 'ops.patrol.init',
    ok,
    dry_run: dryRun,
    interactive: shouldPrompt,
    runner_id: runnerId,
    harness: selectedHarness,
    harness_available: harnessAvailable,
    autonomy: selectedAutonomy,
    env: targetEnv,
    config_path: resolvedConfigPath,
    config_status: configStatus,
    written,
    environment,
    console: consoleCheck,
    next_commands: nextCommands,
    hosting_snippets: hostingSnippets,
    ...(dryRun ? { yaml_preview: yamlContent } : {}),
  }
}

export type { AutonomyLevel }
