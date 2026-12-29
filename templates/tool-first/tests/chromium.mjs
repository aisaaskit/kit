import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

/**
 * Resolve a local Chromium / chrome-headless-shell binary across env overrides,
 * PLAYWRIGHT_BROWSERS_PATH, macOS/Linux ms-playwright caches, and system Chrome paths.
 */
export function resolveChromiumExecutable(opts = {}) {
  const env = opts.env ?? process.env
  const existsFn = opts.existsFn ?? existsSync

  const fromEnv = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || env.CHROME_BIN
  if (fromEnv && existsFn(fromEnv)) return fromEnv

  const cacheRoots = [
    ...(env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0'
      ? [env.PLAYWRIGHT_BROWSERS_PATH]
      : []),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
  ]

  for (const root of cacheRoots) {
    if (!existsFn(root)) continue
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
          if (existsFn(c)) return c
        }
      }
    } catch {
      // ignore cache scan errors
    }
  }

  for (const sys of SYSTEM_CHROMIUM_CANDIDATES) {
    if (existsFn(sys)) return sys
  }
  return undefined
}
