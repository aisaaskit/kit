#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createSandboxRunnerServer,
  isLoopbackHost,
  parseAllowHostProcessEnv,
  parseDisableNetworkEnv,
  parseSandboxCliArgs,
  parseStrictNetworkEnv,
  SANDBOX_RUNNER_VERSION,
  type SandboxIsolationMode,
} from './server.js'

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}="${raw}": must be a positive integer`)
  }
  return parsed
}

function parseNonNegativeInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}="${raw}": must be a non-negative integer`)
  }
  return parsed
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 8788
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT="${raw}": must be an integer between 0 and 65535`)
  }
  return parsed
}

function parseIsolation(raw: string | undefined): SandboxIsolationMode {
  const normalized = (raw ?? 'auto').trim().toLowerCase()
  if (normalized === 'auto' || normalized === 'bwrap' || normalized === 'process') {
    return normalized
  }
  throw new Error(
    `Invalid SANDBOX_ISOLATION="${raw}": must be "auto", "bwrap", or "process"`,
  )
}

export async function runSandboxCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const cliArgs = parseSandboxCliArgs(argv)
  const port = cliArgs.port !== undefined ? cliArgs.port : parsePort(process.env.PORT)
  const host = cliArgs.host || process.env.HOST?.trim() || '127.0.0.1'
  const apiKey = process.env.SANDBOX_API_KEY?.trim() || undefined
  const dataDir = cliArgs.dataDir || process.env.SANDBOX_DATA_DIR?.trim() || undefined
  const workspaceRoot =
    cliArgs.workspaceRoot || process.env.SANDBOX_WORKSPACE_ROOT?.trim() || undefined
  const isolation = cliArgs.isolation ?? parseIsolation(process.env.SANDBOX_ISOLATION)
  const allowUnsandboxedHost =
    cliArgs.allowUnsandboxedHost ||
    parseAllowHostProcessEnv(process.env.SANDBOX_ALLOW_HOST_PROCESS)
  const disableNetwork = parseDisableNetworkEnv(process.env.SANDBOX_DISABLE_NETWORK)
  const strictNetworkIsolation = parseStrictNetworkEnv(process.env.SANDBOX_STRICT_NETWORK)
  const maxTimeoutMs = parsePositiveInt(process.env.SANDBOX_MAX_TIMEOUT_MS, 'SANDBOX_MAX_TIMEOUT_MS')
  const maxOutputBytes = parsePositiveInt(process.env.SANDBOX_MAX_OUTPUT_BYTES, 'SANDBOX_MAX_OUTPUT_BYTES')
  const maxBodyBytes = parsePositiveInt(process.env.SANDBOX_MAX_BODY_BYTES, 'SANDBOX_MAX_BODY_BYTES')
  const maxFileBytes = parsePositiveInt(process.env.SANDBOX_MAX_FILE_BYTES, 'SANDBOX_MAX_FILE_BYTES')
  const maxWorkspaceBytes = parsePositiveInt(
    process.env.SANDBOX_MAX_WORKSPACE_BYTES,
    'SANDBOX_MAX_WORKSPACE_BYTES',
  )
  const maxConcurrentExecs = parsePositiveInt(
    process.env.SANDBOX_MAX_CONCURRENT_EXECS,
    'SANDBOX_MAX_CONCURRENT_EXECS',
  )
  const idleTtlMs = parseNonNegativeInt(process.env.SANDBOX_IDLE_TTL_MS, 'SANDBOX_IDLE_TTL_MS')
  const maxCpuSeconds = parsePositiveInt(
    process.env.SANDBOX_MAX_CPU_SECONDS,
    'SANDBOX_MAX_CPU_SECONDS',
  )
  const maxProcesses = parsePositiveInt(process.env.SANDBOX_MAX_PROCESSES, 'SANDBOX_MAX_PROCESSES')
  const maxMemoryMb = parsePositiveInt(process.env.SANDBOX_MAX_MEMORY_MB, 'SANDBOX_MAX_MEMORY_MB')

  const runner = createSandboxRunnerServer({
    host,
    port,
    apiKey,
    dataDir,
    workspaceRoot,
    isolation,
    enforceSandboxIsolation: true,
    allowUnsandboxedHost,
    disableNetwork,
    strictNetworkIsolation,
    maxTimeoutMs,
    maxOutputBytes,
    maxBodyBytes,
    maxFileBytes,
    maxWorkspaceBytes,
    maxConcurrentExecs,
    idleTtlMs,
    maxCpuSeconds,
    maxProcesses,
    maxMemoryMb,
  })

  const info = await runner.start()
  console.log(
    JSON.stringify({
      event: 'sandbox_runner_started',
      version: SANDBOX_RUNNER_VERSION,
      url: info.url,
      isolation: info.isolation,
      workspaceRoot: runner.workspaceRoot,
      dataDir: runner.dataDir,
      authEnabled: Boolean(apiKey),
      disableNetwork,
      strictNetworkIsolation,
      networkIsolationEnforced: info.isolation === 'bwrap' && disableNetwork,
    }),
  )
  if (info.isolation === 'process' || !isLoopbackHost(host)) {
    console.warn(
      JSON.stringify({
        event: 'sandbox_runner_security_notice',
        isolation: info.isolation,
        host,
        message:
          'sandbox-runner shares the host kernel and is intended for local dev, CI, or single-tenant use. For public multi-tenant workloads, use Cloudflare Containers (@cloudflare/sandbox), E2B, or run inside a microVM / gVisor / Kata boundary.',
      }),
    )
  }

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(JSON.stringify({ event: 'sandbox_runner_stopping', signal }))
    runner
      .close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        console.error('Error closing sandbox-runner:', err)
        process.exit(1)
      })
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

function isDirectCliExecution(): boolean {
  const argv1 = process.argv[1]
  if (typeof argv1 !== 'string' || !argv1) return false
  const selfPath = fileURLToPath(import.meta.url)
  try {
    return realpathSync(argv1) === realpathSync(selfPath)
  } catch {
    return resolve(argv1) === resolve(selfPath)
  }
}

if (isDirectCliExecution()) {
  runSandboxCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
