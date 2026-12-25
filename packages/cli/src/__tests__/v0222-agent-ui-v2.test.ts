import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

let root = ''
let appDir = ''
let agentChatTsx = ''
let copilotPageTsx = ''
let serverSrc = ''
let routesScaffolded: string[] = []

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aisaas-v0222-agent-ui-'))
  appDir = join(root, 'demo-app')
  const init = await runCli(['project', 'init', 'Demo App', '--template', 'tool-first', '--dir', appDir, '--json'])
  expect(init.exitCode).toBe(EXIT_CODES.OK)
  const add = await runCli(['project', 'add', 'agent', '--with-sandbox', '--dir', appDir, '--json'])
  expect(add.exitCode).toBe(EXIT_CODES.OK)
  routesScaffolded = (JSON.parse(add.stdout).data as { routes_scaffolded: string[] }).routes_scaffolded
  agentChatTsx = readFileSync(join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'), 'utf8')
  copilotPageTsx = readFileSync(join(appDir, 'web', 'src', 'pages', 'CopilotPage.tsx'), 'utf8')
  serverSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
}, 60_000)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('v0.2.22 Agent Protocol v2 React UI scaffold', () => {
  it('scaffolds pure React AgentChat.tsx + CopilotPage.tsx with zero inline scripts and full Protocol v2 routes', () => {
    expect(routesScaffolded).toEqual([
      '/api/agent/chat',
      '/api/agent/approve',
      '/api/agent/sessions/:id',
      '/api/agent/files',
      '/api/agent/files/download',
      '/api/agent/sessions',
    ])
    expect(agentChatTsx).not.toMatch(/<script\b/i)
    expect(agentChatTsx).not.toContain('dangerouslySetInnerHTML')
    expect(agentChatTsx).toContain('data-agent-chat="true"')
    expect(copilotPageTsx).toContain('<AgentChat')
    expect(serverSrc).toContain("app.all('/api/agent/*'")
  })

  it('implements SSE streaming, Last-Event-ID reconnect, AbortController + cancel endpoint, and HITL approvals', () => {
    expect(agentChatTsx).toContain('text/event-stream')
    expect(agentChatTsx).toContain('Last-Event-ID')
    expect(agentChatTsx).toContain('/runs/')
    expect(agentChatTsx).toContain('/events')
    expect(agentChatTsx).toContain('/cancel')
    expect(agentChatTsx).toContain('AbortController')
    expect(agentChatTsx).toContain('approval.required')
    expect(agentChatTsx).toContain('Always Allow')
    expect(agentChatTsx).toContain('Edit Args')
    expect(agentChatTsx).toContain('Deny')
  })

  it('implements file uploads, Output Files Panel, safe Markdown/GFM tables, and session switcher', () => {
    expect(agentChatTsx).toContain('FormData')
    expect(agentChatTsx).toContain('data-agent-file-input')
    expect(agentChatTsx).toContain('data-agent-attachments')
    expect(agentChatTsx).toContain('data-agent-stop')
    expect(agentChatTsx).toContain('data-agent-sessions')
    expect(agentChatTsx).toContain('aria-label="Conversation history"')
    expect(agentChatTsx).toContain('agent-table-wrap')
    expect(agentChatTsx).toContain('summarizeToolArgs')
  })
})
