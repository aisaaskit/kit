import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { inspectWranglerD1MigrationTarget } from '../db.js'
import { autoDetectBillingConfig, buildSyntheticSessionSql } from '../qa-billing.js'
import type {
  EphemeralServerMeta,
  ServeDistFreshnessResult,
  StaleDistCheckResult,
} from './types.js'

const STALE_SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.astro', '.wrangler'])

function collectFileMtimes(dir: string, root: string): Array<{ relPath: string; mtimeMs: number }> {
  if (!existsSync(dir)) return []
  const results: Array<{ relPath: string; mtimeMs: number }> = []
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue
      const abs = join(current, entry.name)
      if (entry.isDirectory()) {
        if (STALE_SCAN_SKIP_DIRS.has(entry.name)) continue
        stack.push(abs)
      } else if (entry.isFile()) {
        try {
          const st = statSync(abs)
          results.push({
            relPath: relative(root, abs).replace(/\\/g, '/'),
            mtimeMs: st.mtimeMs,
          })
        } catch {
          // skip transient files
        }
      }
    }
  }
  return results
}

export function detectStaleDist(projectDir: string): StaleDistCheckResult {
  const root = resolve(projectDir)
  const sourceFiles: Array<{ relPath: string; mtimeMs: number }> = [
    ...collectFileMtimes(resolve(root, 'web', 'src'), root),
    ...collectFileMtimes(resolve(root, 'src'), root),
    ...collectFileMtimes(resolve(root, 'shared'), root),
    ...collectFileMtimes(resolve(root, 'public'), root),
    ...collectFileMtimes(resolve(root, 'content'), root),
  ]

  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.name === 'index.html' ||
          /^vite\.config\./i.test(entry.name) ||
          /^astro\.config\./i.test(entry.name))
      ) {
        const abs = resolve(root, entry.name)
        try {
          sourceFiles.push({ relPath: entry.name, mtimeMs: statSync(abs).mtimeMs })
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore unreadable root
  }

  const hasExplicitFrontendSources = sourceFiles.length > 0

  let hasBuildScript = false
  const pkgPath = resolve(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const st = statSync(pkgPath)
      if (st.isFile()) {
        sourceFiles.push({ relPath: 'package.json', mtimeMs: st.mtimeMs })
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
        hasBuildScript = typeof parsed?.scripts?.build === 'string' && parsed.scripts.build.trim().length > 0
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const distFiles = collectFileMtimes(resolve(root, 'dist'), root)
  const distExists = distFiles.length > 0
  const newestDistMtimeMs = distExists ? Math.max(...distFiles.map((f) => f.mtimeMs)) : null

  if (!distExists) {
    let usesNonDistStaticAssets = false
    if (!hasBuildScript) {
      const wranglerCfg = resolveWranglerConfigPath(root)
      if (wranglerCfg) {
        try {
          const rawCfg = readFileSync(wranglerCfg.absolute, 'utf8')
          const assetsDirMatch =
            /"assets"\s*:\s*\{[^}]*"directory"\s*:\s*"([^"]+)"/s.exec(rawCfg) ??
            /\[assets\][\s\S]*?^\s*directory\s*=\s*['"]([^'"]+)['"]/m.exec(rawCfg)
          const assetsDir = assetsDirMatch?.[1]?.trim()
          if (assetsDir && !/(?:^|\/)dist(?:\/|$)/.test(assetsDir)) {
            const resolvedAssets = resolve(dirname(wranglerCfg.absolute), assetsDir)
            if (existsSync(resolvedAssets)) {
              usesNonDistStaticAssets = true
            }
          }
        } catch {
          // ignore unreadable wrangler config
        }
      }
    }
    if ((!hasExplicitFrontendSources && !hasBuildScript) || usesNonDistStaticAssets) {
      return {
        stale: false,
        reason: 'no_frontend_sources',
        dist_exists: false,
        newest_source_mtime_ms: null,
        newest_dist_mtime_ms: null,
        stale_file_count: 0,
        stale_files_sample: [],
      }
    }
    const sorted = [...sourceFiles].sort((a, b) => b.mtimeMs - a.mtimeMs)
    return {
      stale: true,
      reason: 'dist_missing',
      dist_exists: false,
      newest_source_mtime_ms: sorted[0]?.mtimeMs ?? null,
      newest_dist_mtime_ms: null,
      stale_file_count: sorted.length,
      stale_files_sample: sorted.slice(0, 10).map((f) => f.relPath),
    }
  }

  const newestSourceMtimeMs =
    sourceFiles.length > 0 ? Math.max(...sourceFiles.map((f) => f.mtimeMs)) : null
  const staleFiles = sourceFiles
    .filter((f) => f.mtimeMs > newestDistMtimeMs!)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  if (staleFiles.length > 0) {
    return {
      stale: true,
      reason: 'source_newer_than_dist',
      dist_exists: true,
      newest_source_mtime_ms: newestSourceMtimeMs,
      newest_dist_mtime_ms: newestDistMtimeMs,
      stale_file_count: staleFiles.length,
      stale_files_sample: staleFiles.slice(0, 10).map((f) => f.relPath),
    }
  }

  return {
    stale: false,
    reason: 'fresh',
    dist_exists: true,
    newest_source_mtime_ms: newestSourceMtimeMs,
    newest_dist_mtime_ms: newestDistMtimeMs,
    stale_file_count: 0,
    stale_files_sample: [],
  }
}

export function ensureFreshDistForServe(
  projectDir: string,
  opts?: {
    noBuild?: boolean
    runBuild?: (
      pm: 'pnpm' | 'npm',
      args: string[],
      cwd: string,
    ) => { status: number | null; stderr?: string; stdout?: string; error?: Error }
  },
): ServeDistFreshnessResult {
  const root = resolve(projectDir)
  const check = detectStaleDist(root)
  if (!check.stale) {
    return {
      stale_dist_detected: false,
      rebuilt_stale_dist: false,
      stale_files_sample: [],
      check,
    }
  }

  const pkgPath = resolve(root, 'package.json')
  let pkg: { packageManager?: string; scripts?: Record<string, string> } | null = null
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        packageManager?: string
        scripts?: Record<string, string>
      }
    } catch {
      pkg = null
    }
  }

  const hasBuildScript = Boolean(pkg?.scripts?.build && String(pkg.scripts.build).trim().length > 0)
  const hasNodeModules = existsSync(resolve(root, 'node_modules'))
  const sampleText = check.stale_files_sample.slice(0, 5).join(', ')
  const statusDesc = check.reason === 'dist_missing' ? 'missing' : `stale (${sampleText})`

  if (opts?.noBuild) {
    return {
      stale_dist_detected: true,
      rebuilt_stale_dist: false,
      stale_files_sample: check.stale_files_sample,
      warning: `STALE_DIST_DETECTED: dist/ is ${statusDesc}, but auto-rebuild was skipped via --no-build. Run build before serving to avoid stale assets.`,
      check,
    }
  }

  if (!hasBuildScript || !hasNodeModules) {
    const skipReason = !hasBuildScript
      ? 'package.json has no "build" script'
      : 'node_modules is not installed'
    return {
      stale_dist_detected: true,
      rebuilt_stale_dist: false,
      stale_files_sample: check.stale_files_sample,
      warning: `STALE_DIST_DETECTED: dist/ is ${statusDesc}, and auto-rebuild was skipped because ${skipReason}.`,
      check,
    }
  }

  const usePnpm = Boolean(
    pkg?.packageManager?.startsWith('pnpm') || existsSync(resolve(root, 'pnpm-lock.yaml')),
  )
  const pm: 'pnpm' | 'npm' = usePnpm ? 'pnpm' : 'npm'
  const args = usePnpm ? ['build'] : ['run', 'build']
  const buildCommand = `${pm} ${args.join(' ')}`

  const proc = opts?.runBuild
    ? opts.runBuild(pm, args, root)
    : spawnSync(pm, args, {
        cwd: root,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 180000,
      })

  if (proc.error || proc.status !== 0) {
    const errText = (
      (typeof proc.stderr === 'string' ? proc.stderr : '') ||
      (typeof proc.stdout === 'string' ? proc.stdout : '') ||
      proc.error?.message ||
      'unknown build error'
    )
      .trim()
      .slice(-400)
    throw new CliExecutionError({
      code: 'STALE_DIST_DETECTED',
      category: 'runtime',
      reason: `STALE_DIST_DETECTED: dist/ is ${statusDesc} and automatic rebuild (\`${buildCommand}\`) failed (exit ${proc.status ?? 'unknown'}): ${errText}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: `Fix the build error and run \`${buildCommand}\`, or pass --no-build to bypass automatic rebuild.`,
      data: {
        stale_dist_detected: true,
        rebuilt_stale_dist: false,
        stale_files_sample: check.stale_files_sample,
        build_command: buildCommand,
        exit_code: proc.status ?? null,
      },
    })
  }

  return {
    stale_dist_detected: true,
    rebuilt_stale_dist: true,
    stale_files_sample: check.stale_files_sample,
    build_command: buildCommand,
    check,
  }
}

function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo | null
      const port = addr?.port
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr)
        else if (!port) rejectPort(new Error('Failed to allocate a free loopback port.'))
        else resolvePort(port)
      })
    })
  })
}

function resolveWranglerFromPath(): string | null {
  const pathEnv = process.env.PATH ?? ''
  if (!pathEnv) return null
  const names = process.platform === 'win32' ? ['wrangler.cmd', 'wrangler.exe', 'wrangler'] : ['wrangler']
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    for (const name of names) {
      const candidate = join(trimmed, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function resolveLocalWranglerBin(projectDir: string, wranglerDir?: string): string | null {
  if (process.env.AISAAS_WRANGLER_BIN && existsSync(process.env.AISAAS_WRANGLER_BIN)) {
    return process.env.AISAAS_WRANGLER_BIN
  }
  const binName = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  if (wranglerDir) {
    const subBin = resolve(wranglerDir, 'node_modules', '.bin', binName)
    if (existsSync(subBin)) return subBin
  }
  const localBin = resolve(projectDir, 'node_modules', '.bin', binName)
  if (existsSync(localBin)) return localBin
  return resolveWranglerFromPath()
}

function resolveWranglerMigrationsDir(wranglerCfgAbs: string, projectRoot: string): string | null {
  const wranglerDir = dirname(wranglerCfgAbs)
  try {
    const raw = readFileSync(wranglerCfgAbs, 'utf8')
    const jsonMatch = /"migrations_dir"\s*:\s*"([^"]+)"/.exec(raw)
    const tomlMatch = /^\s*migrations_dir\s*=\s*['"]([^'"]+)['"]/m.exec(raw)
    const configured = (jsonMatch?.[1] ?? tomlMatch?.[1])?.trim()
    if (configured) {
      const resolved = resolve(wranglerDir, configured)
      if (existsSync(resolved)) return resolved
    }
  } catch {
    // fallback to standard candidate directories
  }
  const candidates = [
    resolve(wranglerDir, 'database', 'migrations'),
    resolve(wranglerDir, 'migrations'),
    resolve(projectRoot, 'database', 'migrations'),
    resolve(projectRoot, 'migrations'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return null
}

function killProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (!child.pid) return
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal)
      return
    }
  } catch {
    // fallback to direct child kill
  }
  try {
    child.kill(signal)
  } catch {
    // already exited
  }
}

function seedLocalEphemeralAuthSession(
  root: string,
  wranglerBin: string,
  wranglerCfgAbs: string,
  wranglerDir: string,
  d1Binding: string,
  childEnv: NodeJS.ProcessEnv,
): EphemeralServerMeta {
  try {
    const billingCfg = autoDetectBillingConfig(root)
    const inspectRes = spawnSync(
      wranglerBin,
      [
        'd1',
        'execute',
        d1Binding,
        '--local',
        '--config',
        wranglerCfgAbs,
        '--json',
        '--command',
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','accounts','sessions'); PRAGMA table_info(sessions);",
      ],
      { cwd: wranglerDir, env: childEnv, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 },
    )
    const tableNames = new Set<string>()
    const sessionColumns = new Set<string>()
    const stdout = String(inspectRes.stdout ?? '')
    const idx = stdout.indexOf('[')
    if (idx >= 0) {
      const parsed = JSON.parse(stdout.slice(idx)) as Array<{
        results?: Array<{ name?: string }>
      }>
      for (const row of parsed[0]?.results ?? []) {
        if (row.name) tableNames.add(row.name)
      }
      for (const row of parsed[1]?.results ?? []) {
        if (row.name) sessionColumns.add(row.name)
      }
    }
    if (!tableNames.has('sessions') || (!tableNames.has('users') && !tableNames.has('accounts'))) {
      return {}
    }
    const suffix = randomBytes(6).toString('hex')
    const userId = `qa_wt_${suffix}`
    const sessionToken = `qa_wt_tok_${randomBytes(16).toString('hex')}`
    const sql = buildSyntheticSessionSql({ tables: tableNames, sessionColumns }, userId, sessionToken)
    const seedRes = spawnSync(
      wranglerBin,
      ['d1', 'execute', d1Binding, '--local', '--config', wranglerCfgAbs, '--command', sql],
      { cwd: wranglerDir, env: childEnv, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 },
    )
    if (seedRes.status !== 0) {
      return {}
    }
    return {
      authCookie: `${billingCfg.cookie_name}=${sessionToken}`,
      authUserId: userId,
    }
  } catch {
    return {}
  }
}

export async function withEphemeralLocalServer<T>(
  projectDir: string,
  fn: (baseUrl: string, meta?: EphemeralServerMeta) => Promise<T>,
  opts?: { startupTimeoutMs?: number; seedAuthSession?: boolean },
): Promise<T> {
  const root = resolve(projectDir)
  const wranglerCfg = resolveWranglerConfigPath(root)
  if (!wranglerCfg) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `No wrangler config (wrangler.jsonc/json/toml) found in "${root}" for --serve.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const wranglerDir = dirname(wranglerCfg.absolute)
  const wranglerBin = resolveLocalWranglerBin(root, wranglerDir)
  if (!wranglerBin) {
    throw new CliExecutionError({
      code: 'WRANGLER_NOT_FOUND',
      category: 'runtime',
      reason: `Wrangler binary not found in "${resolve(root, 'node_modules', '.bin', 'wrangler')}" or PATH. Install wrangler first or pass --url.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CI: '1',
    WRANGLER_HIDE_BANNER: 'true',
  }
  delete childEnv.CLOUDFLARE_API_TOKEN

  const migrationsDir = resolveWranglerMigrationsDir(wranglerCfg.absolute, root)
  let serverMeta: EphemeralServerMeta = {}
  const d1Target = inspectWranglerD1MigrationTarget(root, 'local')
  if (migrationsDir) {
    if (d1Target.hasD1Binding) {
      const schemaSql = resolve(dirname(migrationsDir), 'schema.sql')
      if (existsSync(schemaSql)) {
        try {
          spawnSync(
            wranglerBin,
            [
              'd1',
              'execute',
              d1Target.binding,
              '--local',
              '--file',
              schemaSql,
              '--config',
              wranglerCfg.absolute,
              '--yes',
            ],
            {
              cwd: wranglerDir,
              env: childEnv,
              stdio: 'pipe',
              timeout: 20000,
            },
          )
        } catch {
          // Best-effort baseline schema bootstrap
        }
      }
      try {
        spawnSync(
          wranglerBin,
          [
            'd1',
            'migrations',
            'apply',
            d1Target.binding,
            '--local',
            '--config',
            wranglerCfg.absolute,
          ],
          {
            cwd: wranglerDir,
            env: childEnv,
            stdio: 'pipe',
            timeout: 25000,
          },
        )
      } catch {
        // Best-effort non-fatal local migration
      }
    }
  }
  if (opts?.seedAuthSession && d1Target.hasD1Binding) {
    serverMeta = seedLocalEphemeralAuthSession(
      root,
      wranglerBin,
      wranglerCfg.absolute,
      wranglerDir,
      d1Target.binding,
      childEnv,
    )
  }

  const port = await allocateFreeLoopbackPort()
  const baseUrl = `http://127.0.0.1:${port}`
  const webCfg = resolve(wranglerDir, 'wrangler.web.toml')
  let tempSecondaryConfig: string | null = null
  let configArgs: string[]
  if (existsSync(webCfg) && webCfg !== wranglerCfg.absolute && wranglerCfg.absolute.endsWith('.toml')) {
    try {
      const rawApiToml = readFileSync(wranglerCfg.absolute, 'utf8')
      let patched = rawApiToml
        .replace(/^(\s*main\s*=\s*)(['"])([^'"]+)\2/m, (_, prefix, _q, relPath) => `${prefix}${JSON.stringify(resolve(wranglerDir, relPath))}`)
        .replace(/^(\s*migrations_dir\s*=\s*)(['"])([^'"]+)\2/m, (_, prefix, _q, relPath) => `${prefix}${JSON.stringify(resolve(wranglerDir, relPath))}`)
        .replace(/^(\s*PUBLIC_ORIGIN\s*=\s*)(['"])[^'"]*\2/m, `$1${JSON.stringify(baseUrl)}`)
      if (/^\[vars\]\s*$/m.test(patched)) {
        const extraVars: string[] = []
        if (!/^\s*PUBLIC_ORIGIN\s*=/m.test(patched)) extraVars.push(`PUBLIC_ORIGIN = ${JSON.stringify(baseUrl)}`)
        if (!/^\s*QUOTA_HASH_SALT\s*=/m.test(patched)) extraVars.push('QUOTA_HASH_SALT = "local-ephemeral-qa-salt-0123456789"')
        if (!/^\s*RATE_LIMIT_SALT\s*=/m.test(patched)) extraVars.push('RATE_LIMIT_SALT = "local-ephemeral-qa-salt-0123456789"')
        if (extraVars.length > 0) {
          patched = patched.replace(/^\[vars\]\s*$/m, `[vars]\n${extraVars.join('\n')}`)
        }
      }
      tempSecondaryConfig = join(tmpdir(), `aisaas-wrangler-api-${process.pid}-${port}.toml`)
      writeFileSync(tempSecondaryConfig, patched, 'utf8')
      configArgs = ['--config', webCfg, '--config', tempSecondaryConfig]
    } catch {
      configArgs = ['--config', webCfg, '--config', wranglerCfg.absolute]
    }
  } else if (existsSync(webCfg) && webCfg !== wranglerCfg.absolute) {
    configArgs = ['--config', webCfg, '--config', wranglerCfg.absolute]
  } else {
    configArgs = ['--config', wranglerCfg.absolute]
  }
  const devArgs = [
    'dev',
    '--local',
    '--port',
    String(port),
    '--ip',
    '127.0.0.1',
    '--host',
    `127.0.0.1:${port}`,
    '--inspector-port',
    '0',
    '--var',
    `PUBLIC_ORIGIN:${baseUrl}`,
    '--var',
    'QUOTA_HASH_SALT:local-ephemeral-qa-salt-0123456789',
    '--var',
    'RATE_LIMIT_SALT:local-ephemeral-qa-salt-0123456789',
    ...configArgs,
  ]

  const child = spawn(wranglerBin, devArgs, {
    cwd: wranglerDir,
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let logRing = ''
  const appendLog = (chunk: Buffer | string) => {
    logRing += String(chunk)
    if (logRing.length > 4096) {
      logRing = logRing.slice(-4096)
    }
  }
  child.stdout?.on('data', appendLog)
  child.stderr?.on('data', appendLog)

  let exited = false
  let exitCode: number | null = null
  const exitPromise = new Promise<void>((resolveExit) => {
    child.once('exit', (code) => {
      exited = true
      exitCode = code
      resolveExit()
    })
    child.once('error', (err) => {
      exited = true
      appendLog(err.message)
      resolveExit()
    })
  })

  const onSignal = (sig: NodeJS.Signals) => {
    if (!exited) {
      killProcessTree(child, 'SIGTERM')
      killProcessTree(child, 'SIGKILL')
    }
    process.exitCode = sig === 'SIGINT' ? 130 : 143
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const startupTimeoutMs = opts?.startupTimeoutMs ?? 25000
    const deadline = Date.now() + startupTimeoutMs
    let ready = false

    while (Date.now() < deadline) {
      if (exited) {
        throw new CliExecutionError({
          code: 'LOCAL_SERVER_EXITED',
          category: 'runtime',
          reason: `Local wrangler dev exited prematurely (code=${exitCode ?? 'unknown'}) before becoming ready.${logRing.trim() ? `\n${logRing.trim()}` : ''}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      try {
        const isLocalReadyResponse = (res: Response): boolean => {
          if (res.status >= 500) return false
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location') ?? ''
            if (loc && !loc.startsWith('/') && !loc.startsWith(baseUrl)) {
              return false
            }
          }
          return true
        }
        for (const probePath of ['/api/health', '/healthz', '/health']) {
          const healthRes = await fetch(`${baseUrl}${probePath}`, {
            headers: { 'X-AISaaS-QA': '1' },
            redirect: 'manual',
            signal: AbortSignal.timeout(1500),
          })
          if (healthRes.status >= 200 && healthRes.status < 400 && isLocalReadyResponse(healthRes)) {
            ready = true
            break
          }
        }
        if (ready) break
        const rootRes = await fetch(`${baseUrl}/`, {
          headers: { 'X-AISaaS-QA': '1' },
          redirect: 'manual',
          signal: AbortSignal.timeout(1500),
        })
        if (isLocalReadyResponse(rootRes)) {
          ready = true
          break
        }
      } catch {
        // Server still booting
      }

      await new Promise((r) => setTimeout(r, 300))
    }

    if (!ready) {
      throw new CliExecutionError({
        code: 'LOCAL_SERVER_TIMEOUT',
        category: 'runtime',
        reason: `Local wrangler dev server did not become responsive on ${baseUrl} within ${startupTimeoutMs}ms.${logRing.trim() ? `\n${logRing.trim()}` : ''}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }

    return await fn(baseUrl, serverMeta)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (!exited) {
      killProcessTree(child, 'SIGTERM')
      const graceTimer = setTimeout(() => {
        if (!exited) killProcessTree(child, 'SIGKILL')
      }, 1500)
      graceTimer.unref()
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))])
      clearTimeout(graceTimer)
    }
    if (tempSecondaryConfig) {
      try {
        unlinkSync(tempSecondaryConfig)
      } catch {
        // best-effort cleanup
      }
    }
  }
}
