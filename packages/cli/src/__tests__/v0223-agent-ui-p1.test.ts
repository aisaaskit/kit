import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

let root = ''
let appDir = ''
let agentChatTsx = ''
let serverSrc = ''

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aisaas-v0223-agent-ui-p1-'))
  appDir = join(root, 'demo-app')
  const init = await runCli([
    'project',
    'init',
    'Demo App',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(init.exitCode).toBe(EXIT_CODES.OK)
  const add = await runCli(['project', 'add', 'agent', '--with-sandbox', '--dir', appDir, '--json'])
  expect(add.exitCode).toBe(EXIT_CODES.OK)
  agentChatTsx = readFileSync(join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'), 'utf8')
  serverSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
}, 60_000)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('v0.2.23 Agent UI P1 (React AgentChat.tsx + --update-ui)', () => {
  it('supports GFM tables, compact composer, session switcher, Regenerate, Edit & Resend, and run cancel/reconnect', () => {
    expect(agentChatTsx).toContain('agent-table-wrap')
    expect(agentChatTsx).toContain('overflow-x-auto')
    expect(agentChatTsx).toContain('rows={2}')
    expect(agentChatTsx).toContain('min-h-[54px]')
    expect(agentChatTsx).toContain('agent-chat__actions-right')
    expect(agentChatTsx).toContain('data-agent-sessions')
    expect(agentChatTsx).toContain('aria-label="Conversation history"')
    expect(agentChatTsx).toContain('Regenerate')
    expect(agentChatTsx).toContain('Save &amp; Resend')
    expect(agentChatTsx).toContain('summarizeToolArgs')
    expect(serverSrc).toContain("app.get('/api/agent/runs/:runId/events'")
    expect(serverSrc).toContain("app.post('/api/agent/runs/:runId/cancel'")
  })

  it('CLI: aisaas project add agent --update-ui updates ONLY AgentChat.tsx and CopilotPage.tsx without touching customized server/agent.ts', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aisaas-v0223-update-ui-'))
    try {
      const targetApp = join(tempRoot, 'custom-app')
      const init = await runCli([
        'project',
        'init',
        'Custom App',
        '--template',
        'tool-first',
        '--dir',
        targetApp,
        '--json',
      ])
      expect(init.exitCode).toBe(EXIT_CODES.OK)
      const add = await runCli(['project', 'add', 'agent', '--dir', targetApp, '--json'])
      expect(add.exitCode).toBe(EXIT_CODES.OK)

      // Customize server/agent.ts, server/index.ts, tests/agent.eval.ts, .dev.vars.example, .gitignore
      const customServerMarker = '// CUSTOM_DOMAIN_AGENT_DO_NOT_OVERWRITE\n'
      const serverPath = join(targetApp, 'server', 'agent.ts')
      const origServer = customServerMarker + readFileSync(serverPath, 'utf8')
      writeFileSync(serverPath, origServer, 'utf8')

      const indexPath = join(targetApp, 'server', 'index.ts')
      const origIndex = readFileSync(indexPath, 'utf8') + '\n// CUSTOM_INDEX_MARKER\n'
      writeFileSync(indexPath, origIndex, 'utf8')

      const evalPath = join(targetApp, 'tests', 'agent.eval.ts')
      const origEval = '// CUSTOM_EVAL_MARKER\n' + readFileSync(evalPath, 'utf8')
      writeFileSync(evalPath, origEval, 'utf8')

      const devVarsPath = join(targetApp, '.dev.vars.example')
      const origDevVars = readFileSync(devVarsPath, 'utf8') + 'CUSTOM_VAR=1\n'
      writeFileSync(devVarsPath, origDevVars, 'utf8')

      const gitignorePath = join(targetApp, '.gitignore')
      const origGitignore = readFileSync(gitignorePath, 'utf8') + '# custom-ignore\n'
      writeFileSync(gitignorePath, origGitignore, 'utf8')

      // Simulate stale React UI files
      const agentChatPath = join(targetApp, 'web', 'src', 'components', 'AgentChat.tsx')
      writeFileSync(agentChatPath, '// stale AgentChat.tsx\n', 'utf8')

      const copilotPath = join(targetApp, 'web', 'src', 'pages', 'CopilotPage.tsx')
      mkdirSync(join(targetApp, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(copilotPath, '// stale CopilotPage.tsx\n', 'utf8')

      // Reject --update-ui on non-agent capability
      const badFlag = await runCli([
        'project',
        'add',
        'billing',
        '--update-ui',
        '--dir',
        targetApp,
        '--json',
      ])
      expect(badFlag.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

      // Run --update-ui
      const upd = await runCli(['project', 'add', 'agent', '--update-ui', '--dir', targetApp, '--json'])
      expect(upd.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(upd.stdout).data as {
        update_ui: boolean
        files_written: string[]
        modified_files: string[]
      }
      expect(data.update_ui).toBe(true)
      expect(data.files_written).toEqual([
        'web/src/components/AgentChat.tsx',
        'web/src/pages/CopilotPage.tsx',
      ])
      expect(data.modified_files).toEqual(data.files_written)

      // Updated React UI files contain full Protocol v2 features
      expect(readFileSync(agentChatPath, 'utf8')).toContain('summarizeToolArgs')
      expect(readFileSync(agentChatPath, 'utf8')).toContain('data-agent-sessions')
      expect(readFileSync(copilotPath, 'utf8')).toContain('<AgentChat')

      // All non-UI files are completely untouched
      expect(readFileSync(serverPath, 'utf8')).toBe(origServer)
      expect(readFileSync(indexPath, 'utf8')).toBe(origIndex)
      expect(readFileSync(evalPath, 'utf8')).toBe(origEval)
      expect(readFileSync(devVarsPath, 'utf8')).toBe(origDevVars)
      expect(readFileSync(gitignorePath, 'utf8')).toBe(origGitignore)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
