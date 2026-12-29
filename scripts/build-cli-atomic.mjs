#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_FILE = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(dirname(SCRIPT_FILE), '..')
const DEFAULT_CLI_DIR = resolve(REPO_ROOT, 'packages', 'cli')

let stagingCounter = 0

function resolveTscInvocation(cliDir, explicitTscBin) {
  if (explicitTscBin) {
    return { command: explicitTscBin, prefixArgs: [] }
  }
  const candidates = [
    resolve(cliDir, 'node_modules', 'typescript', 'bin', 'tsc'),
    resolve(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] }
    }
  }
  return { command: 'tsc', prefixArgs: [] }
}

function formatProcessOutput(stdout, stderr) {
  const parts = []
  const errText = (stderr ?? '').trim()
  const outText = (stdout ?? '').trim()
  if (errText) parts.push(`stderr:\n${errText}`)
  if (outText) parts.push(`stdout:\n${outText}`)
  return parts.join('\n')
}

function runSmokeCommand(nodeBin, binPath, args, { cwd, env, timeoutMs }) {
  const result = spawnSync(nodeBin, [binPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  const label = `node ${binPath} ${args.join(' ')}`

  if (result.error) {
    throw new Error(`Startup smoke gate failed to spawn (${label}): ${result.error.message}`)
  }

  if (result.status !== 0) {
    const output = formatProcessOutput(result.stdout, result.stderr)
    throw new Error(
      `Startup smoke gate failed (${label}) with exit code ${result.status ?? 'null'}` +
        (output ? `\n${output}` : ''),
    )
  }

  const rawStdout = (result.stdout ?? '').trim()
  let parsed
  try {
    parsed = JSON.parse(rawStdout)
  } catch (err) {
    const output = formatProcessOutput(result.stdout, result.stderr)
    throw new Error(
      `Startup smoke gate returned invalid JSON (${label}): ${err instanceof Error ? err.message : String(err)}` +
        (output ? `\n${output}` : ''),
    )
  }

  if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
    throw new Error(
      `Startup smoke gate returned ok !== true (${label}): ${JSON.stringify(parsed)}`,
    )
  }

  return parsed
}

function readExpectedCliVersion(cliDir) {
  const pkgPath = resolve(cliDir, 'package.json')
  if (!existsSync(pkgPath)) {
    throw new Error(`Startup smoke gate failed: package.json not found at ${pkgPath}`)
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    throw new Error(
      `Startup smoke gate failed: invalid package.json at ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!pkg || typeof pkg.version !== 'string' || pkg.version.trim().length === 0) {
    throw new Error(
      `Startup smoke gate failed: package.json at ${pkgPath} is missing a valid string version`,
    )
  }
  return pkg.version.trim()
}

function assertVersionSmokeResponse(parsed, expectedPkgVersion, label) {
  if (parsed.command_id !== 'base.version') {
    throw new Error(
      `Startup smoke gate failed (${label}): expected command_id === 'base.version', got ${JSON.stringify(parsed.command_id)}`,
    )
  }
  const cliVersion = parsed.data?.cli_version
  if (typeof cliVersion !== 'string' || cliVersion.trim().length === 0) {
    throw new Error(
      `Startup smoke gate failed (${label}): expected string data.cli_version, got ${JSON.stringify(cliVersion)}`,
    )
  }
  if (cliVersion !== expectedPkgVersion) {
    throw new Error(
      `Startup smoke gate failed (${label}): data.cli_version (${JSON.stringify(cliVersion)}) does not match package.json version (${JSON.stringify(expectedPkgVersion)})`,
    )
  }
}

function assertDoctorContractSmokeResponse(parsed, label) {
  if (parsed.command_id !== 'base.doctor') {
    throw new Error(
      `Startup smoke gate failed (${label}): expected command_id === 'base.doctor', got ${JSON.stringify(parsed.command_id)}`,
    )
  }
  if (parsed.data?.healthy !== true) {
    throw new Error(
      `Startup smoke gate failed (${label}): expected data.healthy === true, got ${JSON.stringify(parsed.data?.healthy)}`,
    )
  }
  if (parsed.data?.scope !== undefined && parsed.data.scope !== 'contract') {
    throw new Error(
      `Startup smoke gate failed (${label}): expected data.scope === 'contract', got ${JSON.stringify(parsed.data.scope)}`,
    )
  }
  const contractSection = parsed.data?.details?.contract ?? parsed.data?.scopes?.contract
  if (!contractSection || typeof contractSection !== 'object') {
    throw new Error(
      `Startup smoke gate failed (${label}): missing contract audit payload (data.details.contract / data.scopes.contract)`,
    )
  }
  if (contractSection.passed !== true) {
    throw new Error(
      `Startup smoke gate failed (${label}): expected contract.passed === true, got ${JSON.stringify(contractSection.passed)}`,
    )
  }
  const commandCount = Number(contractSection.command_count)
  if (!Number.isFinite(commandCount) || commandCount <= 0) {
    throw new Error(
      `Startup smoke gate failed (${label}): expected contract.command_count > 0, got ${JSON.stringify(contractSection.command_count)}`,
    )
  }
  if (!Array.isArray(contractSection.checks) || contractSection.checks.length === 0) {
    throw new Error(
      `Startup smoke gate failed (${label}): expected non-empty contract.checks array`,
    )
  }
  const failedCheck = contractSection.checks.find(
    (c) => !c || typeof c !== 'object' || c.passed === false || c.ok === false,
  )
  if (failedCheck) {
    throw new Error(
      `Startup smoke gate failed (${label}): contract check failed: ${JSON.stringify(failedCheck)}`,
    )
  }
}

/**
 * Runs the startup smoke gate against a compiled CLI entrypoint (`bin.js`):
 *   1. `node <binPath> --version --json` -> exit 0, valid JSON, `ok === true`,
 *      `command_id === 'base.version'`, `data.cli_version === <cliDir>/package.json#version`
 *   2. `node <binPath> doctor --scope contract --json` -> exit 0, valid JSON, `ok === true`,
 *      `command_id === 'base.doctor'`, `data.healthy === true`,
 *      contract audit `passed === true`, `command_count > 0`, non-empty `checks`
 */
export function runStartupSmokeGate(binPath, options = {}) {
  const {
    cwd = dirname(dirname(binPath)),
    cliDir = cwd,
    expectedVersion,
    nodeBin = process.execPath,
    env = process.env,
    timeoutMs = 30_000,
  } = options

  if (!existsSync(binPath)) {
    throw new Error(`Startup smoke gate failed: CLI entrypoint not found at ${binPath}`)
  }

  const expectedPkgVersion = expectedVersion ?? readExpectedCliVersion(cliDir)

  const versionArgs = ['--version', '--json']
  const version = runSmokeCommand(nodeBin, binPath, versionArgs, {
    cwd,
    env,
    timeoutMs,
  })
  assertVersionSmokeResponse(version, expectedPkgVersion, `node ${binPath} ${versionArgs.join(' ')}`)

  const contractArgs = ['doctor', '--scope', 'contract', '--json']
  const contract = runSmokeCommand(nodeBin, binPath, contractArgs, {
    cwd,
    env,
    timeoutMs,
  })
  assertDoctorContractSmokeResponse(contract, `node ${binPath} ${contractArgs.join(' ')}`)

  return {
    ok: true,
    binPath,
    expectedVersion: expectedPkgVersion,
    checks: [
      { args: versionArgs, response: version },
      { args: contractArgs, response: contract },
    ],
  }
}

/**
 * Compiles `@aisaaskit/cli` into a sibling staging directory, verifies the staged build
 * with the startup smoke gate, and only then atomically swaps it into `dist/`.
 * On any compile or smoke failure, `dist/` is left completely untouched and staging is removed.
 */
export function buildCliAtomic(options = {}) {
  const hasExplicitCliDir = options.cliDir !== undefined
  const {
    cliDir = DEFAULT_CLI_DIR,
    distDir = resolve(cliDir, 'dist'),
    nodeBin = process.execPath,
    tscBin,
    env = process.env,
    timeoutMs = 30_000,
    smokeOnly = false,
    binPath,
  } = options
  const tsconfig =
    options.tsconfig ??
    (existsSync(resolve(cliDir, 'tsconfig.build.json')) ? 'tsconfig.build.json' : 'tsconfig.json')

  if (smokeOnly) {
    const targetBin = binPath ?? resolve(distDir, 'bin.js')
    const smokeCliDir = hasExplicitCliDir || !binPath ? cliDir : dirname(dirname(targetBin))
    const smoke = runStartupSmokeGate(targetBin, {
      cwd: smokeCliDir,
      cliDir: smokeCliDir,
      nodeBin,
      env,
      timeoutMs,
    })
    return { ok: true, mode: 'smoke-only', distDir, binPath: targetBin, smoke }
  }

  const parentDir = dirname(distDir)
  stagingCounter += 1
  const uniqueSuffix = `${process.pid}-${Date.now()}-${stagingCounter}`
  const stagingDir = resolve(parentDir, `.dist-staging-${uniqueSuffix}`)
  const prevDir = resolve(parentDir, `.dist-prev-${uniqueSuffix}`)

  try {
    // 1. Compile TypeScript into isolated sibling staging directory (never mutates dist/).
    const { command, prefixArgs } = resolveTscInvocation(cliDir, tscBin)
    const tscArgs = [...prefixArgs, '-p', tsconfig, '--outDir', stagingDir]
    const tscResult = spawnSync(command, tscArgs, {
      cwd: cliDir,
      env,
      encoding: 'utf8',
    })

    if (tscResult.error) {
      throw new Error(`TypeScript compile failed to spawn (${command}): ${tscResult.error.message}`)
    }
    if (tscResult.status !== 0) {
      const output = formatProcessOutput(tscResult.stdout, tscResult.stderr)
      throw new Error(
        `TypeScript compile failed with exit code ${tscResult.status ?? 'null'}` +
          (output ? `\n${output}` : ''),
      )
    }

    // 1b. Copy static runtime assets for built-in services into stagingDir before smoke gate.
    const gamePoliciesSrc = resolve(cliDir, 'src', 'services', 'game', 'policies')
    if (existsSync(gamePoliciesSrc)) {
      cpSync(gamePoliciesSrc, resolve(stagingDir, 'services', 'game', 'policies'), {
        recursive: true,
      })
    }
    const modalWorkerSrc = resolve(cliDir, 'src', 'services', 'ml', 'modal_worker.py')
    if (existsSync(modalWorkerSrc)) {
      mkdirSync(resolve(stagingDir, 'services', 'ml'), { recursive: true })
      cpSync(modalWorkerSrc, resolve(stagingDir, 'services', 'ml', 'modal_worker.py'))
    }

    // 2. Ensure executable bit and run startup smoke gate against staged build before touching dist/.
    const stagedBin = resolve(stagingDir, 'bin.js')
    if (existsSync(stagedBin)) {
      chmodSync(stagedBin, 0o755)
    }
    const smoke = runStartupSmokeGate(stagedBin, {
      cwd: cliDir,
      cliDir,
      nodeBin,
      env,
      timeoutMs,
    })

    // 3. Atomically swap stagingDir -> distDir, preserving rollback if rename fails.
    const hadPrevDist = existsSync(distDir)
    if (hadPrevDist) {
      rmSync(prevDir, { recursive: true, force: true })
      renameSync(distDir, prevDir)
    }
    try {
      renameSync(stagingDir, distDir)
    } catch (swapErr) {
      if (hadPrevDist && existsSync(prevDir) && !existsSync(distDir)) {
        try {
          renameSync(prevDir, distDir)
        } catch {
          // Best-effort rollback if filesystem swap failed mid-flight.
        }
      }
      throw swapErr
    }

    if (hadPrevDist) {
      rmSync(prevDir, { recursive: true, force: true })
    }

    return {
      ok: true,
      mode: 'atomic-build',
      distDir,
      binPath: resolve(distDir, 'bin.js'),
      smoke,
    }
  } finally {
    // Always remove stagingDir if it wasn't swapped into distDir.
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true })
    }
    // Safely remove residual prevDir when distDir is present (either swapped or rolled back).
    if (existsSync(prevDir) && existsSync(distDir)) {
      rmSync(prevDir, { recursive: true, force: true })
    }
  }
}

function parseCliArgs(argv) {
  const opts = { smokeOnly: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--smoke-only') {
      opts.smokeOnly = true
    } else if (arg === '--cli-dir' && argv[i + 1]) {
      opts.cliDir = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--bin' && argv[i + 1]) {
      opts.binPath = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--tsconfig' && argv[i + 1]) {
      opts.tsconfig = argv[i + 1]
      i += 1
    }
  }
  return opts
}

const isDirectExecution =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === SCRIPT_FILE

if (isDirectExecution) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    buildCliAtomic(opts)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[build-cli-atomic] ${message}\n`)
    process.exitCode = 1
  }
}
