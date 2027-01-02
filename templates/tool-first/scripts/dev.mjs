// Local development orchestrator:
// - `npm run dev`        -> applies local D1 migrations and starts unified single-port Vite + Cloudflare Worker HMR (:4321)
// - `npm run dev -- --split` -> starts legacy dual-process Wrangler Worker API (:8787) + Vite proxy (:4321)
// - `npm run dev:api`    -> applies local D1 migrations and starts Wrangler Worker API (:8787) only
// - `npm run dev:web`    -> starts Vite HMR (:4321) with @cloudflare/vite-plugin
// - `npm run dev:worker` -> builds + prerenders SSR bundle and runs single-port Wrangler Worker + Static Assets (:4321)
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Set(process.argv.slice(2))
const apiOnly = args.has('--api-only')
const splitMode = args.has('--split') || process.env.AISAAS_LEGACY_PROXY === '1'
const workerMode = args.has('--worker') || process.env.AISAAS_DEV_MODE === 'worker'

const ip = process.env.HOST || '127.0.0.1'
if (!['127.0.0.1', 'localhost'].includes(ip)) {
  throw new Error('Use a loopback address (127.0.0.1 or localhost) for local development')
}

const webPort = process.env.PORT || '4321'
const apiPort = process.env.API_PORT || (webPort === '8787' ? '8788' : '8787')
const childEnv = {
  ...process.env,
  CI: '1',
  API_ORIGIN: process.env.API_ORIGIN || `http://${ip}:${apiPort}`,
  ...(splitMode ? { AISAAS_LEGACY_PROXY: '1' } : {}),
}
delete childEnv.CLOUDFLARE_API_TOKEN

const isWindows = process.platform === 'win32'
const resolveBin = (bin) => (isWindows && bin !== 'node' && !bin.endsWith('.cmd') ? `${bin}.cmd` : bin)

function runStep(bin, stepArgs) {
  const result = spawnSync(resolveBin(bin), stepArgs, {
    stdio: 'inherit',
    env: childEnv,
    shell: isWindows,
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (workerMode) {
  runStep('vite', ['build'])
  runStep('node', ['scripts/prerender.mjs'])
  runStep('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local'])
  runStep('wrangler', [
    'dev',
    '--local',
    '--port',
    webPort,
    '--ip',
    ip,
    '--inspector-port',
    '0',
  ])
  process.exit(0)
}

// Ensure ./dist exists so Wrangler does not reject assets.directory before the first build
const distDir = resolve(process.cwd(), 'dist')
if (!existsSync(distDir)) {
  mkdirSync(distDir, { recursive: true })
  writeFileSync(resolve(distDir, '.keep'), '', 'utf8')
}

runStep('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local'])

if (apiOnly) {
  runStep('wrangler', [
    'dev',
    '--local',
    '--port',
    apiPort,
    '--ip',
    ip,
    '--inspector-port',
    '0',
  ])
  process.exit(0)
}

if (!splitMode) {
  runStep('vite', ['--host', ip, '--port', webPort])
  process.exit(0)
}

const children = [
  spawn(
    resolveBin('wrangler'),
    ['dev', '--local', '--port', apiPort, '--ip', ip, '--inspector-port', '0'],
    { stdio: 'inherit', env: childEnv, shell: isWindows },
  ),
  spawn(resolveBin('vite'), ['--host', ip, '--port', webPort], {
    stdio: 'inherit',
    env: childEnv,
    shell: isWindows,
  }),
]

let shuttingDown = false
function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM')
  }
  process.exit(code)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

for (const child of children) {
  child.on('exit', (code) => {
    shutdown(code ?? 0)
  })
}
