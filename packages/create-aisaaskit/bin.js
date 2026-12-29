#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { realpathSync } from 'node:fs'
import { stdin, stdout, stderr } from 'node:process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCli } from '@aisaaskit/cli'

export const VALUE_FLAGS = new Set([
  '--name',
  '--template',
  '--theme',
  '--dir',
  '--domain',
  '--sandbox-domain',
  '--with',
  '--billing',
  '--auth',
  '--format',
  '--env',
  '--console-env',
  '--project',
  '--app',
  '--context',
  '--workspace',
  '--url',
  '--token',
  '--plugins-dir',
])

export function hasPositionalName(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return i + 1 < args.length
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_FLAGS.has(arg)) i++
      continue
    }
    return true
  }
  return false
}

function hasFlag(args, ...names) {
  return args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)))
}

async function main() {
  const rawArgs = process.argv.slice(2)

  if (hasFlag(rawArgs, '--version', '-v', '-V')) {
    const versionArgs = ['--version']
    if (hasFlag(rawArgs, '--json')) versionArgs.push('--json')
    const fmtIdx = rawArgs.findIndex((a) => a === '--format' || a.startsWith('--format='))
    if (fmtIdx !== -1) {
      if (rawArgs[fmtIdx].includes('=')) {
        versionArgs.push(rawArgs[fmtIdx])
      } else if (rawArgs[fmtIdx + 1]) {
        versionArgs.push('--format', rawArgs[fmtIdx + 1])
      }
    }
    const out = await runCli(versionArgs, {
      cwd: process.cwd(),
      onStderr: (line) => stderr.write(line + '\n'),
    })
    if (out.stdout) stdout.write(out.stdout)
    process.exitCode = out.exitCode
    return
  }

  if (hasFlag(rawArgs, '--help', '-h')) {
    const helpArgs = ['project', 'init', '--help']
    if (hasFlag(rawArgs, '--json')) helpArgs.push('--json')
    const fmtIdx = rawArgs.findIndex((a) => a === '--format' || a.startsWith('--format='))
    if (fmtIdx !== -1) {
      if (rawArgs[fmtIdx].includes('=')) {
        helpArgs.push(rawArgs[fmtIdx])
      } else if (rawArgs[fmtIdx + 1]) {
        helpArgs.push('--format', rawArgs[fmtIdx + 1])
      }
    }
    const out = await runCli(helpArgs, {
      cwd: process.cwd(),
      onStderr: (line) => stderr.write(line + '\n'),
    })
    if (out.stdout) stdout.write(out.stdout)
    process.exitCode = out.exitCode
    return
  }

  const forwardArgs = [...rawArgs]
  const wantsHelpOrJson = hasFlag(rawArgs, '--json', '--format', '--yes', '-y', '--name')
  if (!hasPositionalName(rawArgs) && !hasFlag(rawArgs, '--name')) {
    let projectName = 'my-app'
    if (stdin.isTTY && stdout.isTTY && !wantsHelpOrJson) {
      const rl = createInterface({ input: stdin, output: stdout })
      try {
        const answer = (await rl.question('Project name (my-app): ')).trim()
        if (answer) projectName = answer
      } finally {
        rl.close()
      }
    }
    forwardArgs.unshift(projectName)
  }

  if (!hasFlag(forwardArgs, '--template')) {
    const ddIdx = forwardArgs.indexOf('--')
    if (ddIdx !== -1) {
      forwardArgs.splice(ddIdx, 0, '--template', 'tool-first')
    } else {
      forwardArgs.push('--template', 'tool-first')
    }
  }

  const out = await runCli(['project', 'init', ...forwardArgs], {
    cwd: process.cwd(),
    onStderr: (line) => stderr.write(line + '\n'),
  })
  if (out.stdout) stdout.write(out.stdout)
  process.exitCode = out.exitCode
}

export function isDirectExecution(argv1 = process.argv[1], metaUrl = import.meta.url) {
  if (typeof argv1 !== 'string' || !argv1) return false
  const resolvedArgv = resolve(argv1)
  const resolvedMeta = fileURLToPath(metaUrl)
  try {
    return realpathSync(resolvedArgv) === realpathSync(resolvedMeta)
  } catch {
    return resolvedArgv === resolvedMeta
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    stderr.write(`create-aisaaskit failed: ${(err && err.message) || String(err)}\n`)
    process.exitCode = 1
  })
}
