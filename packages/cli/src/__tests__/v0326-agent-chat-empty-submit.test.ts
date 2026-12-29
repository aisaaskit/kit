import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { renderAgentChatTsxSource } from '../services/project/agent-chat-react.js'

describe('AgentChat.tsx empty-submit validation contract (TK-1cd424c95c28)', () => {
  it('does not disable the Send submit button on empty input and renders inline role="alert" validation feedback', () => {
    const tsx = renderAgentChatTsxSource()

    // Submit button must NOT be gated by disabled={!input.trim()}, which causes
    // EMPTY_HERO_DEAD_CLICK on /copilot during headless browser walkthroughs.
    expect(tsx).not.toContain('disabled={!input.trim()}')

    // Submit button remains type="submit" and clickable when idle
    expect(tsx).toMatch(/<button\s+type="submit"\s+className=/)

    // Inline validation state + role="alert" feedback + aria-invalid wiring
    expect(tsx).toContain('validationError')
    expect(tsx).toContain('setValidationError')
    expect(tsx).toContain('role="alert"')
    expect(tsx).toContain('data-validation-error')
    expect(tsx).toContain('aria-invalid={Boolean(validationError)}')
    expect(tsx).toContain('aria-describedby=')
  })

  it('clears inline validation error on input change, sendMessage, and new session', () => {
    const tsx = renderAgentChatTsxSource()

    // Empty submit in handleSubmit sets validation error and avoids sending
    const handleSubmitMatch = tsx.match(/const handleSubmit = [\s\S]*?\n  \}/)
    expect(handleSubmitMatch).not.toBeNull()
    expect(handleSubmitMatch?.[0]).toContain('if (!input.trim())')
    expect(handleSubmitMatch?.[0]).toContain('setValidationError(')

    // Empty Enter key submit also sets validation error
    const handleKeyDownMatch = tsx.match(/const handleKeyDown = [\s\S]*?\n  \}/)
    expect(handleKeyDownMatch).not.toBeNull()
    expect(handleKeyDownMatch?.[0]).toContain('if (!input.trim())')
    expect(handleKeyDownMatch?.[0]).toContain('setValidationError(')

    // Typing clears the validation error
    expect(tsx).toContain('if (validationError) setValidationError(null)')

    // Starting a new session or sending a message clears stale validation error
    const handleNewSessionMatch = tsx.match(/const handleNewSession = [\s\S]*?\n  \}/)
    expect(handleNewSessionMatch?.[0]).toContain('setValidationError(null)')
  })

  it('scaffolds and updates AgentChat.tsx without disabled={!input.trim()} via project add agent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aisaas-tk-agentchat-'))
    try {
      const appDir = join(root, 'copilot-demo')
      const init = await runCli([
        'project',
        'init',
        'Copilot Demo',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(init.exitCode).toBe(EXIT_CODES.OK)

      const add = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(add.exitCode).toBe(EXIT_CODES.OK)

      const generated = readFileSync(
        join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'),
        'utf8',
      )
      expect(generated).not.toContain('disabled={!input.trim()}')
      expect(generated).toContain('role="alert"')
      expect(generated).toContain('aria-invalid={Boolean(validationError)}')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
