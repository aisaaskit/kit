// Global test isolation: tests must never read the developer's real
// ~/.config/aisaas credentials or reach the real Control Plane.
// (Leak found 2026-12-22: sample-app / {{APP_SLUG}} / fixture-sandbox URLs
// were written into https://console.aisaaskit.app by the CLI test suite.)
//
// We redirect HOME (not AISAAS_HOME_DIR) so tests that set HOME or
// AISAAS_HOME_DIR themselves keep working unchanged.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

const realHome = homedir()
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  for (const root of [
    join(realHome, 'Library', 'Caches', 'ms-playwright'),
    join(realHome, '.cache', 'ms-playwright'),
  ]) {
    if (existsSync(root)) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = root
      break
    }
  }
}

let createdTestHome: string | null = null

function cleanupTestHome(): void {
  if (!createdTestHome) return
  const target = createdTestHome
  createdTestHome = null
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

if (!process.env.AISAAS_HOME_DIR) {
  const home = mkdtempSync(join(tmpdir(), 'aisaas-test-home-'))
  createdTestHome = home
  // Deploy/db tests assume a Wrangler OAuth login exists (they use mock wrangler
  // bins and assert CLOUDFLARE_API_TOKEN is stripped). Provide a dummy one so
  // results no longer depend on the developer machine.
  const wranglerCfg = join(home, '.wrangler', 'config')
  mkdirSync(wranglerCfg, { recursive: true })
  writeFileSync(join(wranglerCfg, 'default.toml'), 'oauth_token = "test-dummy"\n', 'utf8')
  process.env.HOME = home
  afterAll(() => {
    cleanupTestHome()
  })
  process.once('exit', cleanupTestHome)
}
for (const key of [
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'DASHBOARD_API_TOKEN',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'AISAAS_WORKSPACE',
  'XDG_CONFIG_HOME',
]) {
  delete process.env[key]
}
