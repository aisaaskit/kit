import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { hasPositiveNumericGuardrail } from '../services/project/capabilities/index.js'

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(template: 'tool-first' | 'game-portal' = 'tool-first'): Promise<string> {
  const root = makeTempDir('aisaas-v0219-agent-')
  const appDir = join(root, 'demo-app')
  const res = await runCli([
    'project',
    'init',
    'Demo App',
    '--template',
    template,
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.2.19 agent CLI & template fixes', () => {
  describe('TK-8beacf99f09e: hasPositiveNumericGuardrail supports constants, ternaries, and runtime expressions while rejecting invalid caps', () => {
    it('accepts positive numeric literals, local constants, ternary expressions, Math.min, and config member lookups', () => {
      const dynamicGuardrailsSrc = `
import { createAgentLoop } from '@aisaaskit/agent'

const MAX_STEPS = 8
const MAX_COST_USD = { member: 0.25, guest: 0.08 } as const

export function buildAgent(actor: { signedIn: boolean }, config: { maxSteps: number }, limit: number) {
  return createAgentLoop({
    maxSteps: MAX_STEPS,
    maxCostUsd: actor.signedIn ? MAX_COST_USD.member : MAX_COST_USD.guest,
  })
}
`
      expect(hasPositiveNumericGuardrail(dynamicGuardrailsSrc, 'maxSteps')).toBe(true)
      expect(hasPositiveNumericGuardrail(dynamicGuardrailsSrc, 'maxCostUsd')).toBe(true)

      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: 8, maxCostUsd: 0.25 })`,
          'maxSteps',
        ),
      ).toBe(true)
      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: 8, maxCostUsd: 0.25 })`,
          'maxCostUsd',
        ),
      ).toBe(true)
      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: Math.min(10, limit), maxCostUsd: config.maxCostUsd ?? 0.25 })`,
          'maxSteps',
        ),
      ).toBe(true)
      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: Math.min(10, limit), maxCostUsd: config.maxCostUsd ?? 0.25 })`,
          'maxCostUsd',
        ),
      ).toBe(true)
      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: config.maxSteps, maxCostUsd: resolveBudget(actor) })`,
          'maxSteps',
        ),
      ).toBe(true)
      expect(
        hasPositiveNumericGuardrail(
          `createAgentLoop({ maxSteps: config.maxSteps, maxCostUsd: resolveBudget(actor) })`,
          'maxCostUsd',
        ),
      ).toBe(true)

      // Multiline ternary expression
      const multilineTernary = `
const MAX_COST_USD = { member: 0.25, guest: 0.08 } as const
createAgentLoop({
  maxSteps: 10,
  maxCostUsd: actor.signedIn
    ? MAX_COST_USD.member
    : MAX_COST_USD.guest,
})
`
      expect(hasPositiveNumericGuardrail(multilineTernary, 'maxCostUsd')).toBe(true)
    })

    it('rejects missing property, zero, negative, Infinity, NaN, nullish, booleans, strings, bad local consts, and bad ternary branches', () => {
      // Missing property or type-annotation-only
      expect(hasPositiveNumericGuardrail(`createAgentLoop({ maxCostUsd: 0.25 })`, 'maxSteps')).toBe(
        false,
      )
      expect(
        hasPositiveNumericGuardrail(`interface Cfg { maxSteps: number; maxCostUsd: number }`, 'maxSteps'),
      ).toBe(false)

      // Invalid inline values
      const badValues = [
        '0',
        '-1',
        '-0.5',
        'Infinity',
        'Number.POSITIVE_INFINITY',
        '-Infinity',
        'NaN',
        'Number.NaN',
        'null',
        'undefined',
        'false',
        "''",
        '""',
      ]
      for (const bad of badValues) {
        expect(
          hasPositiveNumericGuardrail(`createAgentLoop({ maxSteps: ${bad} })`, 'maxSteps'),
          `expected maxSteps: ${bad} to be rejected`,
        ).toBe(false)
        expect(
          hasPositiveNumericGuardrail(`createAgentLoop({ maxCostUsd: ${bad} })`, 'maxCostUsd'),
          `expected maxCostUsd: ${bad} to be rejected`,
        ).toBe(false)
      }

      // Bad same-file const bindings
      for (const badConst of ['0', '-1', 'Infinity', 'Number.POSITIVE_INFINITY', 'NaN', 'null']) {
        expect(
          hasPositiveNumericGuardrail(
            `const MAX_STEPS = ${badConst}\ncreateAgentLoop({ maxSteps: MAX_STEPS })`,
            'maxSteps',
          ),
          `expected const MAX_STEPS = ${badConst} to be rejected`,
        ).toBe(false)
      }

      // Bad object-property const binding referenced in ternary
      expect(
        hasPositiveNumericGuardrail(
          `const MAX_COST_USD = { member: 0.25, guest: 0 } as const\ncreateAgentLoop({ maxCostUsd: actor.signedIn ? MAX_COST_USD.member : MAX_COST_USD.guest })`,
          'maxCostUsd',
        ),
      ).toBe(false)

      // Bad ternary branches
      for (const badBranch of ['0', '-1', 'Infinity', 'null', 'undefined']) {
        expect(
          hasPositiveNumericGuardrail(
            `createAgentLoop({ maxCostUsd: actor.signedIn ? 0.25 : ${badBranch} })`,
            'maxCostUsd',
          ),
          `expected ternary branch ${badBranch} to be rejected`,
        ).toBe(false)
      }
    })

    it('passes and fails aisaas project verify --json accurately for constant/ternary vs zero/Infinity guardrails', async () => {
      const appDir = await initSampleApp()
      const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const agentPath = join(appDir, 'server', 'agent.ts')
      const baseSrc = `import { createAgentLoop } from '@aisaaskit/agent'
const MAX_STEPS = 8
const MAX_COST_USD = { member: 0.25, guest: 0.08 } as const
export function makeAgent(actor: { signedIn: boolean }, router: any) {
  return createAgentLoop({
    router,
    model: 'default',
    maxSteps: MAX_STEPS,
    maxCostUsd: actor.signedIn ? MAX_COST_USD.member : MAX_COST_USD.guest,
  })
}
`
      writeFileSync(agentPath, baseSrc, 'utf8')
      const passVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(passVerify.exitCode).toBe(EXIT_CODES.OK)

      // Failing case 1: maxSteps: 0
      writeFileSync(agentPath, baseSrc.replace('maxSteps: MAX_STEPS', 'maxSteps: 0'), 'utf8')
      const failZero = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(failZero.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(failZero.stdout).toContain('maxSteps guardrail')

      // Failing case 2: maxCostUsd: Infinity
      writeFileSync(
        agentPath,
        baseSrc.replace(
          'maxCostUsd: actor.signedIn ? MAX_COST_USD.member : MAX_COST_USD.guest',
          'maxCostUsd: Infinity',
        ),
        'utf8',
      )
      const failInfinity = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(failInfinity.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(failInfinity.stdout).toContain('maxCostUsd guardrail')

      // Failing case 3: const MAX_STEPS = 0
      writeFileSync(agentPath, baseSrc.replace('const MAX_STEPS = 8', 'const MAX_STEPS = 0'), 'utf8')
      const failConstZero = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(failConstZero.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(failConstZero.stdout).toContain('maxSteps guardrail')
    })
  })

  describe('TK-f5e19f26af63: .gitignore unignores .env.example and .dev.vars.example in templates and during app add agent', () => {
    it('places !.env.example right after .env* and !.dev.vars.example right after .dev.vars* in all 4 template gitignore files', () => {
      const files = [
        'templates/tool-first/.gitignore',
        'templates/tool-first/gitignore.template',
        'templates/game-portal/.gitignore',
        'templates/game-portal/gitignore.template',
      ]
      for (const rel of files) {
        const lines = readFileSync(join(REPO_ROOT, rel), 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        const envIdx = lines.indexOf('.env*')
        const devVarsIdx = lines.indexOf('.dev.vars*')
        expect(envIdx, `${rel} missing .env*`).toBeGreaterThanOrEqual(0)
        expect(lines[envIdx + 1], `${rel} missing !.env.example right after .env*`).toBe(
          '!.env.example',
        )
        expect(devVarsIdx, `${rel} missing .dev.vars*`).toBeGreaterThanOrEqual(0)
        expect(
          lines[devVarsIdx + 1],
          `${rel} missing !.dev.vars.example right after .dev.vars*`,
        ).toBe('!.dev.vars.example')
      }
    })

    it('appends !.dev.vars.example to existing .gitignore during app add agent (honoring --dry-run and idempotency)', async () => {
      const appDir = await initSampleApp()
      const gitignorePath = join(appDir, '.gitignore')
      const legacyGitignore = 'node_modules/\n.env*\n.dev.vars*\n*.log\n'
      writeFileSync(gitignorePath, legacyGitignore, 'utf8')

      // 1. --dry-run reports .gitignore as planned without mutating disk
      const dryRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--dry-run', '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryData = JSON.parse(dryRes.stdout).data as { files_written: string[] }
      expect(dryData.files_written).toContain('.gitignore')
      expect(readFileSync(gitignorePath, 'utf8')).toBe(legacyGitignore)

      // 2. Real run appends !.dev.vars.example
      const run1 = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(run1.exitCode).toBe(EXIT_CODES.OK)
      const run1Data = JSON.parse(run1.stdout).data as { files_written: string[] }
      expect(run1Data.files_written).toContain('.gitignore')
      expect(run1Data.files_written).toContain('.dev.vars.example')
      expect(existsSync(join(appDir, '.dev.vars.example'))).toBe(true)

      const updatedGitignore = readFileSync(gitignorePath, 'utf8')
      const lines = updatedGitignore.split(/\r?\n/).map((l) => l.trim())
      expect(lines).toContain('.dev.vars*')
      expect(lines).toContain('!.dev.vars.example')
      expect(lines.indexOf('!.dev.vars.example')).toBeGreaterThan(lines.indexOf('.dev.vars*'))

      // 3. Re-running is strictly idempotent
      const run2 = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(run2.exitCode).toBe(EXIT_CODES.OK)
      const run2Data = JSON.parse(run2.stdout).data as {
        already_enabled: boolean
        files_written: string[]
      }
      expect(run2Data.already_enabled).toBe(true)
      expect(run2Data.files_written).toEqual([])
      expect(readFileSync(gitignorePath, 'utf8')).toBe(updatedGitignore)
    })
  })

  describe('TK-7098c7b827e2: app add agent scaffolds server/agent.ts with artifact_read alongside workspace fs_read without collision', () => {
    it('wires createArtifactReadTool({ name: "artifact_read" }) cleanly in server/agent.ts without conflicting with fs_read', async () => {
      const appDir = await initSampleApp()
      const res = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const agentSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
      expect(agentSrc).toContain('createArtifactReadTool')
      expect(agentSrc).toContain("createArtifactReadTool({ name: 'artifact_read' })")
      expect(agentSrc).toContain('artifactReadTool')
      expect(agentSrc).toContain('createWorkspaceFsTools')
      expect(agentSrc).toContain('sessionStore')
      expect(agentSrc).not.toContain('fs_read')
      expect(agentSrc).not.toContain('as never')
    })
  })

  describe('Agent file attachments, Stop/Abort UX, and /api/agent/files scaffold', () => {
    it('scaffolds CSP-safe AgentChat.astro, public/js/agent-chat.js, and server/agent.ts with file upload & stop controls (Mode A & Mode B)', async () => {
      const appDir = await initSampleApp()
      const res = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const data = JSON.parse(res.stdout).data as { routes_scaffolded: string[] }
      expect(data.routes_scaffolded).toContain('/api/agent/files')

      // 1. React AgentChat.tsx: attachment input, chip list, stop button, zero inline scripts, FormData, AbortController, X-Visitor-Id
      const agentTsx = readFileSync(
        join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'),
        'utf8',
      )
      expect(agentTsx).toContain("filesEndpoint = '/api/agent/files'")
      expect(agentTsx).toContain('data-files-endpoint={filesEndpoint}')
      expect(agentTsx).toContain('data-agent-file-input')
      expect(agentTsx).toContain('data-agent-attachments')
      expect(agentTsx).toContain('data-agent-stop')
      expect(agentTsx).not.toMatch(/<script\b/i)
      expect(agentTsx).toContain('FormData')
      expect(agentTsx).toContain('attachments')
      expect(agentTsx).toContain('AbortController')
      expect(agentTsx).toContain("'Stopped'")
      expect(agentTsx).toContain('X-Visitor-Id')
      expect(agentTsx).toContain('X-AISaaS-QA')

      // 3. server/agent.ts (Mode A): /api/agent/files + resolveWorkspaceFs, no resolveSandbox
      const agentSrcModeA = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
      expect(agentSrcModeA).toContain('createAgentHandlers')
      expect(agentSrcModeA).toContain("app.post('/api/agent/files'")
      expect(agentSrcModeA).toContain('handlers.handleFiles(c.req.raw)')
      expect(agentSrcModeA).toContain('resolveWorkspaceFs: (actor) => getActorWorkspaceFs(actor.actorKey)')
      expect(agentSrcModeA).not.toContain('resolveSandbox')
      expect(agentSrcModeA).not.toContain('as never')

      // 4. server/agent.ts (Mode B --with-sandbox): also passes resolveSandbox
      const sandboxRes = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(sandboxRes.exitCode).toBe(EXIT_CODES.OK)
      const agentSrcModeB = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
      expect(agentSrcModeB).toContain("app.post('/api/agent/files'")
      expect(agentSrcModeB).toContain('handlers.handleFiles(c.req.raw)')
      expect(agentSrcModeB).toContain('resolveWorkspaceFs: (actor) => getActorWorkspaceFs(actor.actorKey)')
      expect(agentSrcModeB).toContain('resolveSandbox: () => sandboxAdapter')
      expect(agentSrcModeB).not.toContain('as never')
    })
  })
})
