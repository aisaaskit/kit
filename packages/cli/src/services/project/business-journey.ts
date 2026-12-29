import { execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

export function resolveFallbackChromiumPath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  }
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN
  }
  const cacheRoots = [
    ...(process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0'
      ? [process.env.PLAYWRIGHT_BROWSERS_PATH]
      : []),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
  ]
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue
    try {
      const dirs = readdirSync(root)
        .filter((d) => d.startsWith('chromium_headless_shell-') || d.startsWith('chromium-'))
        .sort()
        .reverse()
      for (const dir of dirs) {
        const candidates = [
          join(root, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
          join(root, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
          join(root, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
          join(root, dir, 'chrome-linux', 'headless_shell'),
          join(root, dir, 'chrome-linux', 'chrome'),
          join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ]
        for (const c of candidates) {
          if (existsSync(c)) return c
        }
      }
    } catch {
      // ignore cache scan error
    }
  }
  const systemCandidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  for (const c of systemCandidates) {
    if (existsSync(c)) return c
  }
  return undefined
}

const report = z.object({
  steps: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,80}$/),
        passed: z.boolean(),
      }),
    )
    .min(1)
    .max(100),
})

export async function runBusinessJourney(dir: string, file: string, url: URL) {
  const root = realpathSync(dir)
  const script = realpathSync(resolve(root, file))
  if (!relative(root, script).startsWith('tests' + sep) || !script.endsWith('.mjs')) {
    throw new Error('Expected a trusted tests/*.mjs script inside the project')
  }
  const target = new URL(url)
  target.searchParams.set('utm_source', 'qa')
  const fallbackChrome = resolveFallbackChromiumPath()
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AISAAS_JOURNEY_URL: target.toString(),
    ...(fallbackChrome && !process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && !process.env.CHROME_BIN
      ? { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fallbackChrome }
      : {}),
  }
  const { stdout } = await promisify(execFile)(process.execPath, [script], {
    cwd: root,
    timeout: 120000,
    killSignal: 'SIGKILL',
    env: childEnv,
  })
  const { steps } = report.parse(JSON.parse(stdout.trim().split('\n').at(-1) ?? ''))
  if (new Set(steps.map((s) => s.id)).size !== steps.length) throw new Error('Duplicate journey steps')
  return steps
}
