import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'

describe('human-readable default CLI output', () => {
  it('renders grouped section tables for `aisaas` / `--help` with complete untruncated SUMMARY text', async () => {
    const res = await runCli([])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('AISaaS CLI')
    expect(res.stdout).toContain('QUICK COMMANDS')
    expect(res.stdout).toContain('CONSOLE & ACCESS')
    expect(res.stdout).toContain('DISCOVERY')
    expect(res.stdout).not.toContain('WORKSPACE & DISCOVERY')
    expect(res.stdout).toContain('BUILD & SHIP')
    expect(res.stdout).toContain('AI, OPS & GROWTH')
    expect(res.stdout).toContain('AGENT META')
    expect(res.stdout).toContain('DOMAIN')
    expect(res.stdout).toContain('SUMMARY')
    expect(res.stdout).not.toContain('…')
    expect(res.stdout).toContain('logs, and graph')
    expect(res.stdout).toContain('pain mining, spy, and domain')
    expect(res.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('renders full untruncated command summaries and flag descriptions, and wraps cleanly under narrow maxWidth', async () => {
    const growthHelp = await runCli(['growth', '--help'])
    expect(growthHelp.exitCode).toBe(0)
    expect(growthHelp.stdout).not.toContain('…')

    const cmdHelp = await runCli(['growth', 'diagnose', '--help'])
    expect(cmdHelp.exitCode).toBe(0)
    expect(cmdHelp.stdout).not.toContain('…')

    // Narrow terminal width wraps the last column with hanging indentation instead of truncating with `…`
    const narrow = formatHuman(growthHelp.result, { color: false, maxWidth: 88 })
    expect(narrow).not.toContain('…')
    expect(narrow).toContain('growth diagnose')
  })

  it('renders service command table for `aisaas qa` and `aisaas qa --help`', async () => {
    const res1 = await runCli(['qa'])
    expect(res1.exitCode).toBe(0)
    expect(res1.stdout).toContain('aisaaskit qa')
    expect(res1.stdout).toContain('qa smoke')
    expect(res1.stdout.trimStart().startsWith('{')).toBe(false)

    const res2 = await runCli(['qa', '--help'])
    expect(res2.exitCode).toBe(0)
    expect(res2.stdout).toContain('qa walkthrough')
  })

  it('renders command flags table for `aisaas qa smoke --help`', async () => {
    const res = await runCli(['qa', 'smoke', '--help'])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('aisaaskit qa smoke')
    expect(res.stdout).toContain('FLAGS')
    expect(res.stdout).toContain('--url')
    expect(res.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('renders readable checks for `aisaas doctor` and identity card for `aisaas whoami`', async () => {
    const doc = await runCli(['doctor'])
    expect(doc.stdout).toContain('AISaaS Doctor')
    expect(doc.stdout).toContain('CHECK')
    expect(doc.stdout.trimStart().startsWith('{')).toBe(false)

    const who = await runCli(['whoami'])
    expect(who.stdout).toContain('AISaaS Identity')
    expect(who.stdout).toContain('Active Env:')
    expect(who.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('preserves strict JSON envelope when `--json` is passed', async () => {
    const res = await runCli(['version', '--json'])
    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout)
    expect(env.schema_version).toBe(1)
    expect(env.ok).toBe(true)
    expect(env.command_id).toBe('base.version')
  })
})
