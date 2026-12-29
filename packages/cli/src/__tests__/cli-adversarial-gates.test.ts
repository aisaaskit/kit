import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { formatHuman } from '../core/format.js'
import {
  ensureFreshGlobalCliPolicy,
  SYNC_POLICY_REFRESH_TIMEOUT_MS,
} from '../core/update-notifier.js'
import { runCli } from '../index.js'
import { evaluateProjectLifecycle } from '../services/project/lifecycle-next.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, '')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('CLI adversarial guardrails (meta gate --full)', () => {
  it('1. dirty $HOME with stray wrangler.jsonc/package.json never misclassifies as project adopt', async () => {
    const fakeHome = makeTempDir('aisaas-adv-dirty-home-')
    writeFileSync(
      join(fakeHome, 'wrangler.jsonc'),
      JSON.stringify({ name: 'stray-root-worker', main: 'index.ts' }),
      'utf8',
    )
    writeFileSync(
      join(fakeHome, 'package.json'),
      JSON.stringify({ name: 'home-stray', private: true }),
      'utf8',
    )

    // Direct detector check & end-to-end CLI invocation with HOME=fakeHome and cwd=fakeHome
    const prevHome = process.env.HOME
    const prevNoUpdate = process.env.AISAAS_NO_UPDATE_CHECK
    try {
      process.env.HOME = fakeHome
      process.env.AISAAS_NO_UPDATE_CHECK = '1'

      const report = evaluateProjectLifecycle({ dir: fakeHome, offline: true })
      expect(report.stage).toBe('S0_DISCOVERY')
      expect(report.stage_code).toBe('S0')
      expect(report.next_options.some((o) => o.command.includes('project adopt'))).toBe(false)

      const res = await runCli(['next', '--dir', fakeHome, '--json'], { cwd: fakeHome })
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout)
      expect(env.ok).toBe(true)
      expect(env.data.stage).toBe('S0_DISCOVERY')
      expect(env.data.stage_code).toBe('S0')
      expect(
        (env.data.next_options as Array<{ command: string }>).some((o) =>
          o.command.includes('project adopt'),
        ),
      ).toBe(false)
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevNoUpdate === undefined) delete process.env.AISAAS_NO_UPDATE_CHECK
      else process.env.AISAAS_NO_UPDATE_CHECK = prevNoUpdate
    }
  })

  it('2. COLUMNS=80 and COLUMNS=160 default --help never wraps lines and stays <=24 lines', async () => {
    const res = await runCli([])
    expect(res.exitCode).toBe(EXIT_CODES.OK)

    for (const cols of [80, 160] as const) {
      const rendered = formatHuman(res.result, { color: false, maxWidth: cols })
      const lines = rendered.trimEnd().split('\n')

      expect(lines.length, `COLUMNS=${cols} exceeded 24 lines (${lines.length})`).toBeLessThanOrEqual(24)
      expect(rendered, `COLUMNS=${cols} unexpectedly truncated with ellipsis`).not.toContain('…')

      // Every visible line must fit within terminal columns (zero soft wrapping)
      for (const line of lines) {
        const plain = stripAnsi(line)
        expect(
          plain.length,
          `COLUMNS=${cols} line exceeded ${cols} cols (${plain.length}): "${plain}"`,
        ).toBeLessThanOrEqual(cols)
      }

      // Every table row stays on a single line (no hanging-indent continuation lines)
      const hangingLines = lines.filter((l) => /^\s{12,}\S/.test(stripAnsi(l)))
      expect(hangingLines, `COLUMNS=${cols} wrapped table cells`).toEqual([])

      // Separator lines respect 108-col aesthetic cap
      const sepLines = lines.filter((l) => /^\s*─+/.test(stripAnsi(l)))
      expect(sepLines.length).toBeGreaterThan(0)
      for (const sep of sepLines) {
        expect(stripAnsi(sep).length).toBeLessThanOrEqual(Math.min(cols, 108))
      }
    }
  })

  it('3. offline / blackhole network gracefully degrades within <=1.5s without throwing', async () => {
    const isolatedHome = makeTempDir('aisaas-adv-offline-')
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        )
      })

    const startedPolicy = Date.now()
    const policyRes = await ensureFreshGlobalCliPolicy({
      env: {
        HOME: isolatedHome,
        XDG_CONFIG_HOME: join(isolatedHome, '.config'),
        AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      },
      fetchImpl: hangingFetch,
      timeoutMs: SYNC_POLICY_REFRESH_TIMEOUT_MS,
    })
    const policyElapsedMs = Date.now() - startedPolicy

    expect(policyRes.refreshed).toBe(false)
    expect(policyRes.evaluation.status).not.toBe('blocked_min_required')
    expect(policyElapsedMs).toBeLessThanOrEqual(SYNC_POLICY_REFRESH_TIMEOUT_MS + 300)

    // Offline CLI `next` exits 0 rapidly with zero network errors
    const prevHome = process.env.HOME
    const prevNoUpdate = process.env.AISAAS_NO_UPDATE_CHECK
    try {
      process.env.HOME = isolatedHome
      process.env.AISAAS_NO_UPDATE_CHECK = '1'
      const startedCli = Date.now()
      const cliRes = await runCli(['next', '--dir', isolatedHome, '--json'], { cwd: isolatedHome })
      const cliElapsedMs = Date.now() - startedCli
      expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
      expect(cliElapsedMs).toBeLessThanOrEqual(1500)
      const parsed = JSON.parse(cliRes.stdout)
      expect(parsed.ok).toBe(true)
      expect(parsed.data.stage).toBe('S0_DISCOVERY')
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevNoUpdate === undefined) delete process.env.AISAAS_NO_UPDATE_CHECK
      else process.env.AISAAS_NO_UPDATE_CHECK = prevNoUpdate
    }
  })
})
