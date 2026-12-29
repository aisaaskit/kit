import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult } from '../../../core/envelope.js'
import { CommandRegistry } from '../../../core/registry.js'

export type SandboxVerifyCheckStatus = 'passed' | 'failed' | 'warn' | 'skipped'

export interface SandboxVerifyCheck {
  id: string
  category: 'local' | 'sandbox' | 'app'
  title: string
  status: SandboxVerifyCheckStatus
  duration_ms: number
  detail: string
  remediation?: string
}

export interface SandboxVerifyReport {
  checked_at: string
  modes: Array<'local' | 'sandbox' | 'app'>
  passed: number
  failed: number
  warnings: number
  skipped: number
  total: number
  score_pct: number
  verdict: 'passed' | 'failed'
  checks: SandboxVerifyCheck[]
}

const DEFAULT_USER_AGENT = 'AISaaS-CLI-SandboxVerify/1.0'

const AI_SANDBOX_VERIFY_SPEC: CommandSpec = {
  id: 'console.ai.sandbox.verify',
  path: ['console', 'ai', 'sandbox', 'verify'],
  summary:
    'Verify Agent + Sandbox security, Protocol v2 contracts, lazy lifecycle, and live runner/site health',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description:
          'Local AISaaS project directory to audit (runs automatically when neither --sandbox-url nor --app-url is passed, or alongside them when --dir is specified)',
      },
      'sandbox-url': {
        type: 'string',
        description:
          'HTTP Sandbox Runner base URL (e.g. https://runtime.aisaaskit.app or http://127.0.0.1:8788) to run live non-destructive security, streaming, binary, and isolation probes against',
      },
      'api-key': {
        type: 'string',
        description:
          'Bearer API key for --sandbox-url (defaults to process.env.SANDBOX_API_KEY when omitted)',
      },
      'app-url': {
        type: 'string',
        description:
          'Deployed site origin (e.g. https://my-app-sandbox.workers.dev) to run live /api/agent/* Protocol v2, upload, security-header, and cross-actor isolation probes against',
      },
      'timeout-ms': {
        type: 'string',
        description: 'Per-probe HTTP timeout in milliseconds (default: 15000)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      checked_at: { type: 'string' },
      modes: { type: 'array', items: { type: 'string' } },
      passed: { type: 'number' },
      failed: { type: 'number' },
      warnings: { type: 'number' },
      skipped: { type: 'number' },
      total: { type: 'number' },
      score_pct: { type: 'number' },
      verdict: { type: 'string', enum: ['passed', 'failed'] },
      checks: { type: 'array', items: { type: 'object' } },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Auditing a local project for Agent Protocol v2 UI/backend contract parity, lazySandbox lifecycle, and production microVM readiness',
    'Probing a live HTTP sandbox runner (/healthz, 401 auth gate, path traversal jail, binary fidelity, SSE /exec/stream, network-off isolation)',
    'Smoke-testing a deployed site /api/agent/* endpoints (sessions, validation 400s, file upload, cross-actor isolation, download security headers)',
  ],
  avoidWhen: [
    'Running LLM behavioral golden eval suites (use `aisaaskit console ai eval run`)',
  ],
  examples: [
    'aisaaskit console ai sandbox verify --dir . --json',
    'aisaaskit console ai sandbox verify --sandbox-url https://runtime.aisaaskit.app --json',
    'aisaaskit console ai sandbox verify --app-url https://my-app-sandbox.workers.dev --json',
    'aisaaskit console ai sandbox verify --dir . --sandbox-url http://127.0.0.1:8788 --app-url https://my-app-sandbox.workers.dev --json',
  ],
}

async function runCheck(
  id: string,
  category: 'local' | 'sandbox' | 'app',
  title: string,
  fn: () => Promise<{ status: SandboxVerifyCheckStatus; detail: string; remediation?: string }>,
): Promise<SandboxVerifyCheck> {
  const started = Date.now()
  try {
    const out = await fn()
    return {
      id,
      category,
      title,
      status: out.status,
      duration_ms: Math.max(0, Date.now() - started),
      detail: out.detail,
      ...(out.remediation ? { remediation: out.remediation } : {}),
    }
  } catch (err) {
    return {
      id,
      category,
      title,
      status: 'failed',
      duration_ms: Math.max(0, Date.now() - started),
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort('timeout'), timeoutMs)
  try {
    const headers = new Headers(init.headers ?? {})
    if (!headers.has('user-agent')) {
      headers.set('user-agent', DEFAULT_USER_AGENT)
    }
    return await fetch(url, { ...init, headers, signal: ac.signal })
  } finally {
    clearTimeout(timer)
  }
}

function readOptionalFile(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export async function runLocalAgentSandboxAudit(dir: string): Promise<SandboxVerifyCheck[]> {
  const checks: SandboxVerifyCheck[] = []
  const serverPath = resolve(dir, 'server', 'agent.ts')
  const serverSrc = readOptionalFile(serverPath)

  const chatCandidates = [
    resolve(dir, 'web', 'src', 'components', 'AgentChat.tsx'),
    resolve(dir, 'src', 'components', 'AgentChat.tsx'),
  ]
  const chatPath = chatCandidates.find((p) => existsSync(p))
  const chatSrc = chatPath ? readOptionalFile(chatPath) : null

  checks.push(
    await runCheck('L01', 'local', 'Agent server module & wildcard route wiring', async () => {
      if (!serverSrc) {
        return {
          status: 'failed',
          detail: 'Missing server/agent.ts in project directory.',
          remediation: 'Run `aisaaskit project add agent --with-sandbox --dir . --json`.',
        }
      }
      const hasWildcard = /app\.all\s*\(\s*['"]\/api\/agent\/\*['"]/.test(serverSrc)
      if (!hasWildcard) {
        return {
          status: 'failed',
          detail: 'server/agent.ts is missing app.all("/api/agent/*", ...) fallback routing.',
          remediation:
            'Add wildcard fallback delegation to handlers.handleRequest so Protocol v2+ endpoints work automatically.',
        }
      }
      return {
        status: 'passed',
        detail: 'server/agent.ts present with Protocol v2 wildcard fallback routing.',
      }
    }),
  )

  checks.push(
    await runCheck('L02', 'local', 'Lazy sandbox zero-wake lifecycle', async () => {
      if (!serverSrc) {
        return { status: 'skipped', detail: 'Skipped (server/agent.ts missing).' }
      }
      const usesSandbox =
        /resolveSandbox\s*:/.test(serverSrc) || /createSandboxTools\s*\(/.test(serverSrc)
      if (!usesSandbox) {
        return {
          status: 'passed',
          detail: 'Pure Edge agent mode (Mode A) — zero container/sandbox runtime needed.',
        }
      }
      const hasLazy = /lazySandbox\s*:\s*true/.test(serverSrc)
      if (!hasLazy) {
        return {
          status: 'failed',
          detail: 'Sandbox is wired without `lazySandbox: true` in createAgentHandlers.',
          remediation:
            'Set `lazySandbox: true` (and optionally `destroySandboxAfterBatch: true` for pay-per-second microVMs) in createAgentHandlers.',
        }
      }
      return {
        status: 'passed',
        detail: 'Sandbox configured with `lazySandbox: true` (zero wake on upload/list/edge turns).',
      }
    }),
  )

  checks.push(
    await runCheck('L03', 'local', 'Production microVM isolation readiness', async () => {
      if (!serverSrc) {
        return { status: 'skipped', detail: 'Skipped (server/agent.ts missing).' }
      }
      const usesSandbox =
        /resolveSandbox\s*:/.test(serverSrc) || /createSandboxTools\s*\(/.test(serverSrc)
      if (!usesSandbox) {
        return { status: 'passed', detail: 'Mode A pure edge agent — no sandbox isolation risk.' }
      }
      const hasMicroVm =
        /createE2BSandboxAdapter|createCloudflareNativeSandboxAdapter/.test(serverSrc)
      const hasHttpRunner = /createHttpSandboxAdapter/.test(serverSrc)
      const hasExecApproval = /requireExecApproval\s*:\s*true/.test(serverSrc)

      if (!hasExecApproval) {
        return {
          status: 'failed',
          detail: 'createSandboxTools does not enforce `requireExecApproval: true`.',
          remediation: 'Pass `{ requireExecApproval: true }` to createSandboxTools().',
        }
      }
      if (!hasMicroVm && hasHttpRunner) {
        return {
          status: 'warn',
          detail:
            'Only HTTP Sandbox Runner / legacy DO binding is wired (`requireExecApproval: true` OK). For public multi-tenant production, prefer E2B or Cloudflare Native Containers.',
          remediation:
            'Use `aisaaskit project add agent --with-sandbox --sandbox-provider e2b` or wire `createCloudflareNativeSandboxAdapter` / `createE2BSandboxAdapter`.',
        }
      }
      return {
        status: 'passed',
        detail: 'MicroVM sandbox adapter + `requireExecApproval: true` configured.',
      }
    }),
  )

  checks.push(
    await runCheck('L04', 'local', 'AgentChat.tsx Protocol v2 request contract (prompt & decisions)', async () => {
      if (!chatSrc) {
        return {
          status: 'warn',
          detail: 'No AgentChat.tsx found (skipped UI contract check).',
          remediation: 'Run `aisaaskit project add agent --update-ui` if using built-in React chat UI.',
        }
      }
      const issues: string[] = []
      if (!/\bprompt\s*:/.test(chatSrc)) {
        issues.push('POST /chat missing "prompt" field (legacy "message" causes HTTP 400)')
      }
      if (!/\bdecisions\s*:/.test(chatSrc)) {
        issues.push('POST /approve missing Protocol v2 "decisions" map (causes HTTP 400)')
      }
      if (!chatSrc.includes('editedArgs')) {
        issues.push('POST /approve missing "editedArgs" field')
      }
      if (issues.length > 0) {
        return {
          status: 'failed',
          detail: issues.join('; '),
          remediation: 'Run `aisaaskit project add agent --update-ui --dir . --json` to upgrade AgentChat.tsx.',
        }
      }
      return {
        status: 'passed',
        detail: 'AgentChat.tsx sends Protocol v2 `prompt`, `decisions`, and `editedArgs`.',
      }
    }),
  )

  checks.push(
    await runCheck('L05', 'local', 'AgentChat.tsx SSE events, ?dir=outputs & 403 stale-session recovery', async () => {
      if (!chatSrc) {
        return { status: 'skipped', detail: 'Skipped (AgentChat.tsx not present).' }
      }
      const issues: string[] = []
      for (const requiredToken of [
        'text_delta',
        'tool_approval_requested',
        'tool_output_delta',
        'file_created',
        'run_complete',
        '?dir=outputs',
      ]) {
        if (!chatSrc.includes(requiredToken)) {
          issues.push(`missing "${requiredToken}"`)
        }
      }
      if (!/res\.status\s*===\s*403/.test(chatSrc)) {
        issues.push('missing automatic 403 stale-session localStorage rotation')
      }
      if (issues.length > 0) {
        return {
          status: 'failed',
          detail: `AgentChat.tsx Protocol v2 gaps: ${issues.join(', ')}.`,
          remediation: 'Run `aisaaskit project add agent --update-ui --dir . --json`.',
        }
      }
      return {
        status: 'passed',
        detail: 'AgentChat.tsx handles Protocol v2 SSE events, ?dir=outputs, and 403 auto-recovery.',
      }
    }),
  )

  return checks
}

export async function runLiveSandboxProbes(
  rawBaseUrl: string,
  apiKey: string | undefined,
  timeoutMs: number,
): Promise<SandboxVerifyCheck[]> {
  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, '')
  const checks: SandboxVerifyCheck[] = []
  const probeSandboxId = `cli-verify-${randomBytes(4).toString('hex')}`
  const authHeaders: Record<string, string> = {
    'content-type': 'application/json',
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  }

  let healthData: Record<string, unknown> | null = null
  checks.push(
    await runCheck('S01', 'sandbox', 'Runner /healthz capability & isolation check', async () => {
      const parsedUrl = new URL(baseUrl)
      const isLoopback =
        parsedUrl.hostname === '127.0.0.1' ||
        parsedUrl.hostname === 'localhost' ||
        parsedUrl.hostname === '::1' ||
        parsedUrl.hostname === '[::1]'
      const res = await fetchWithTimeout(`${baseUrl}/healthz`, { method: 'GET' }, timeoutMs)
      if (!res.ok) {
        return { status: 'failed', detail: `GET /healthz returned HTTP ${res.status}.` }
      }
      healthData = (await res.json()) as Record<string, unknown>
      if (healthData.ok !== true) {
        return { status: 'failed', detail: `/healthz returned ok !== true: ${JSON.stringify(healthData)}` }
      }
      const isolation = String(healthData.isolation ?? 'unknown')
      const multiTenantSafe = healthData.multiTenantSafe === true
      const limits = (healthData.limits ?? {}) as Record<string, unknown>
      if (parsedUrl.protocol !== 'https:' && !isLoopback) {
        return {
          status: 'warn',
          detail: `Healthy (v${String(healthData.version ?? '?')}), but non-loopback runner uses plaintext HTTP.`,
          remediation: 'Terminate TLS (e.g. Cloudflare Tunnel or HTTPS reverse proxy) before sending SANDBOX_API_KEY.',
        }
      }
      if (isolation !== 'bwrap') {
        return {
          status: 'warn',
          detail: `Healthy (v${String(healthData.version ?? '?')}), isolation="${isolation}", multiTenantSafe=${String(multiTenantSafe)}.`,
          remediation:
            'Run on Linux with bubblewrap (`bwrap`) or use microVM providers (E2B / Cloudflare Containers) for stronger isolation.',
        }
      }
      return {
        status: 'passed',
        detail: `Healthy (v${String(healthData.version ?? '?')}), isolation=bwrap, disableNetwork=${String(limits.disableNetwork)}, maxConcurrentExecs=${String(limits.maxConcurrentExecs ?? '?')}, multiTenantSafe=${String(multiTenantSafe)}.`,
      }
    }),
  )

  checks.push(
    await runCheck('S02', 'sandbox', 'Unauthenticated request rejected with 401', async () => {
      const res = await fetchWithTimeout(
        `${baseUrl}/sandboxes/${probeSandboxId}/exec`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'echo unauth' }),
        },
        timeoutMs,
      )
      if (res.status === 401) {
        return { status: 'passed', detail: 'Unauthenticated POST /exec correctly returned HTTP 401.' }
      }
      if (!apiKey) {
        return {
          status: 'warn',
          detail: `No API key enforced (HTTP ${res.status}). Acceptable only on localhost loopback.`,
          remediation: 'Configure SANDBOX_API_KEY before exposing the runner beyond 127.0.0.1.',
        }
      }
      return {
        status: 'failed',
        detail: `Expected HTTP 401 without Authorization header, got HTTP ${res.status}.`,
      }
    }),
  )

  try {
    checks.push(
      await runCheck('S03', 'sandbox', 'Path traversal (../../etc/passwd) blocked', async () => {
        const res = await fetchWithTimeout(
          `${baseUrl}/sandboxes/${probeSandboxId}/files/read`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ path: '../../etc/passwd' }),
          },
          timeoutMs,
        )
        if (res.status === 400 || res.status === 403) {
          return {
            status: 'passed',
            detail: `Traversal probe blocked cleanly with HTTP ${res.status}.`,
          }
        }
        return {
          status: 'failed',
          detail: `Expected 400/403 on path traversal, got HTTP ${res.status}.`,
        }
      }),
    )

    checks.push(
      await runCheck('S04', 'sandbox', 'Binary base64 lossless round-trip', async () => {
        const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x42])
        const b64 = Buffer.from(sample).toString('base64')
        const wRes = await fetchWithTimeout(
          `${baseUrl}/sandboxes/${probeSandboxId}/files/write`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ path: 'verify-bin.dat', content: b64, encoding: 'base64' }),
          },
          timeoutMs,
        )
        if (!wRes.ok) {
          return { status: 'failed', detail: `POST /files/write failed with HTTP ${wRes.status}.` }
        }
        const rRes = await fetchWithTimeout(
          `${baseUrl}/sandboxes/${probeSandboxId}/files/read`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ path: 'verify-bin.dat', encoding: 'base64' }),
          },
          timeoutMs,
        )
        if (!rRes.ok) {
          return { status: 'failed', detail: `POST /files/read failed with HTTP ${rRes.status}.` }
        }
        const body = (await rRes.json()) as { content?: string; encoding?: string }
        if (body.content !== b64) {
          return {
            status: 'failed',
            detail: `Binary content mismatch (expected ${b64}, got ${String(body.content)}).`,
          }
        }
        return { status: 'passed', detail: '8-byte binary payload (including 0x00/0xFF) verified byte-exact.' }
      }),
    )

    checks.push(
      await runCheck('S05', 'sandbox', 'Streaming SSE execution (/exec/stream)', async () => {
        const res = await fetchWithTimeout(
          `${baseUrl}/sandboxes/${probeSandboxId}/exec/stream`,
          {
            method: 'POST',
            headers: { ...authHeaders, accept: 'text/event-stream' },
            body: JSON.stringify({ command: 'printf "out-ok\\n"; printf "err-ok\\n" >&2' }),
          },
          timeoutMs,
        )
        if (!res.ok) {
          return { status: 'failed', detail: `POST /exec/stream returned HTTP ${res.status}.` }
        }
        const text = await res.text()
        const hasOut = text.includes('out-ok')
        const hasErr = text.includes('err-ok')
        const hasExit = text.includes('event: exit')
        if (!hasOut || !hasErr || !hasExit) {
          return {
            status: 'failed',
            detail: `Incomplete SSE frames (stdout=${hasOut}, stderr=${hasErr}, exit=${hasExit}).`,
          }
        }
        return { status: 'passed', detail: 'SSE stream delivered stdout, stderr, and exit frames cleanly.' }
      }),
    )

    checks.push(
      await runCheck('S06', 'sandbox', 'Network egress isolation check', async () => {
        const res = await fetchWithTimeout(
          `${baseUrl}/sandboxes/${probeSandboxId}/exec`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              command:
                'if command -v curl >/dev/null 2>&1; then (curl -sI --max-time 2 https://1.1.1.1 >/dev/null 2>&1 && echo NET_OPEN || echo NET_BLOCKED); else echo NO_CURL; fi',
              network: 'off',
            }),
          },
          timeoutMs,
        )
        if (!res.ok) {
          return { status: 'failed', detail: `POST /exec returned HTTP ${res.status}.` }
        }
        const body = (await res.json()) as { stdout?: string; exitCode?: number }
        const out = (body.stdout ?? '').trim()
        if (out.includes('NET_BLOCKED')) {
          return { status: 'passed', detail: 'Outbound network egress is blocked inside sandbox.' }
        }
        if (out.includes('NET_OPEN')) {
          return {
            status: 'warn',
            detail: 'Outbound network is reachable from sandbox (likely non-bwrap or disableNetwork=false).',
            remediation: 'Enable `SANDBOX_DISABLE_NETWORK=true` with Linux `bwrap` or use isolated microVMs.',
          }
        }
        return {
          status: 'passed',
          detail: `Exec succeeded (output=${out || 'empty'}, exitCode=${String(body.exitCode ?? 0)}).`,
        }
      }),
    )
  } finally {
    // Always clean up the ephemeral probe sandbox
    await fetchWithTimeout(
      `${baseUrl}/sandboxes/${probeSandboxId}/destroy`,
      {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      },
      Math.min(timeoutMs, 5000),
    ).catch(() => undefined)
  }

  return checks
}

export async function runLiveAppAgentProbes(
  rawAppUrl: string,
  timeoutMs: number,
): Promise<SandboxVerifyCheck[]> {
  const baseUrl = rawAppUrl.trim().replace(/\/+$/, '')
  const checks: SandboxVerifyCheck[] = []
  const actorA = `v_cliverifyA_${randomBytes(4).toString('hex')}`
  const actorB = `v_cliverifyB_${randomBytes(4).toString('hex')}`
  const actorACookies = new Map<string, string>()

  const captureCookies = (res: Response, jar: Map<string, string>): void => {
    const rawSetCookie = res.headers.get('set-cookie')
    if (!rawSetCookie) return
    for (const part of rawSetCookie.split(/,(?=\s*[A-Za-z0-9_.-]+=)/)) {
      const pair = part.split(';')[0]?.trim()
      if (!pair) continue
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }

  const buildActorAHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
    const cookieHeader = [...actorACookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    return {
      'X-AISaaS-QA': '1',
      'X-Visitor-Id': actorA,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...extra,
    }
  }
  const headersB = { 'X-AISaaS-QA': '1', 'X-Visitor-Id': actorB }

  checks.push(
    await runCheck('A01', 'app', 'GET /api/agent/sessions reachable', async () => {
      const res = await fetchWithTimeout(
        `${baseUrl}/api/agent/sessions`,
        { method: 'GET', headers: buildActorAHeaders() },
        timeoutMs,
      )
      captureCookies(res, actorACookies)
      if (!res.ok) {
        return { status: 'failed', detail: `GET /api/agent/sessions returned HTTP ${res.status}.` }
      }
      const data = (await res.json()) as { ok?: boolean; sessions?: unknown[] }
      if (!Array.isArray(data.sessions)) {
        return { status: 'failed', detail: 'Response missing `sessions` array.' }
      }
      return {
        status: 'passed',
        detail: `HTTP 200 OK (${data.sessions.length} existing sessions for fresh QA actor).`,
      }
    }),
  )

  checks.push(
    await runCheck('A02', 'app', 'POST /api/agent/chat & /approve Protocol v2 validation', async () => {
      const badChat = await fetchWithTimeout(
        `${baseUrl}/api/agent/chat`,
        {
          method: 'POST',
          headers: buildActorAHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ sessionId: 'verify-bad', message: 'legacy-field-without-prompt' }),
        },
        timeoutMs,
      )
      captureCookies(badChat, actorACookies)
      const badApprove = await fetchWithTimeout(
        `${baseUrl}/api/agent/approve`,
        {
          method: 'POST',
          headers: buildActorAHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ sessionId: 'verify-bad' }),
        },
        timeoutMs,
      )
      captureCookies(badApprove, actorACookies)
      if (badChat.status !== 400 || badApprove.status !== 400) {
        return {
          status: 'failed',
          detail: `Expected HTTP 400 for malformed chat/approve payloads (got chat=${badChat.status}, approve=${badApprove.status}).`,
        }
      }
      return {
        status: 'passed',
        detail: 'Malformed /chat and /approve payloads cleanly rejected with HTTP 400.',
      }
    }),
  )

  let uploadedPath: string | null = null
  checks.push(
    await runCheck('A03', 'app', 'POST /api/agent/files upload & listing', async () => {
      const upRes = await fetchWithTimeout(
        `${baseUrl}/api/agent/files`,
        {
          method: 'POST',
          headers: buildActorAHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({
            files: [{ filename: 'cli-verify-probe.txt', content: 'aisaas-verify-ok' }],
          }),
        },
        timeoutMs,
      )
      captureCookies(upRes, actorACookies)
      if (upRes.status !== 200 && upRes.status !== 201) {
        return { status: 'failed', detail: `POST /api/agent/files returned HTTP ${upRes.status}.` }
      }
      const upData = (await upRes.json()) as { files?: Array<{ path?: string }> }
      uploadedPath = upData.files?.[0]?.path ?? null
      if (!uploadedPath) {
        return { status: 'failed', detail: 'Upload succeeded but response missing files[0].path.' }
      }
      const listRes = await fetchWithTimeout(
        `${baseUrl}/api/agent/files?dir=uploads`,
        { method: 'GET', headers: buildActorAHeaders() },
        timeoutMs,
      )
      if (!listRes.ok) {
        return { status: 'failed', detail: `GET /api/agent/files?dir=uploads returned HTTP ${listRes.status}.` }
      }
      const listData = (await listRes.json()) as { files?: Array<{ path?: string }> }
      const found = (listData.files ?? []).some((f) => f.path === uploadedPath)
      if (!found) {
        return { status: 'failed', detail: `Uploaded file "${uploadedPath}" not listed in ?dir=uploads.` }
      }
      return { status: 'passed', detail: `Uploaded and listed "${uploadedPath}" cleanly.` }
    }),
  )

  checks.push(
    await runCheck('A04', 'app', 'Download security headers & cross-actor isolation', async () => {
      if (!uploadedPath) {
        return { status: 'skipped', detail: 'Skipped (A03 upload did not produce a file path).' }
      }
      const dlSelf = await fetchWithTimeout(
        `${baseUrl}/api/agent/files/download?path=${encodeURIComponent(uploadedPath)}`,
        { method: 'GET', headers: buildActorAHeaders() },
        timeoutMs,
      )
      if (!dlSelf.ok) {
        return { status: 'failed', detail: `Owner download returned HTTP ${dlSelf.status}.` }
      }
      const nosniff = dlSelf.headers.get('x-content-type-options') === 'nosniff'
      const cspSandbox = (dlSelf.headers.get('content-security-policy') ?? '').includes('sandbox')
      const content = await dlSelf.text()
      if (content !== 'aisaas-verify-ok' || !nosniff || !cspSandbox) {
        return {
          status: 'failed',
          detail: `Download check failed (contentOk=${content === 'aisaas-verify-ok'}, nosniff=${nosniff}, cspSandbox=${cspSandbox}).`,
        }
      }

      const dlOther = await fetchWithTimeout(
        `${baseUrl}/api/agent/files/download?path=${encodeURIComponent(uploadedPath)}`,
        { method: 'GET', headers: headersB },
        timeoutMs,
      )
      if (dlOther.status !== 403 && dlOther.status !== 404) {
        return {
          status: 'failed',
          detail: `Cross-actor download leak! Expected 403/404, got HTTP ${dlOther.status}.`,
        }
      }
      const sessProbe = await fetchWithTimeout(
        `${baseUrl}/api/agent/sessions/nonexistent-probe-${randomBytes(3).toString('hex')}`,
        { method: 'GET', headers: headersB },
        timeoutMs,
      )
      if (sessProbe.status !== 403 && sessProbe.status !== 404) {
        return {
          status: 'failed',
          detail: `Unexpected status on foreign session probe (expected 403/404, got HTTP ${sessProbe.status}).`,
        }
      }
      return {
        status: 'passed',
        detail: `Owner download verified (nosniff + sandbox CSP), cross-actor download blocked (HTTP ${dlOther.status}), foreign session blocked (HTTP ${sessProbe.status}).`,
      }
    }),
  )

  return checks
}

export function buildSandboxVerifyReport(
  modes: Array<'local' | 'sandbox' | 'app'>,
  checks: SandboxVerifyCheck[],
): SandboxVerifyReport {
  const passed = checks.filter((c) => c.status === 'passed').length
  const failed = checks.filter((c) => c.status === 'failed').length
  const warnings = checks.filter((c) => c.status === 'warn').length
  const skipped = checks.filter((c) => c.status === 'skipped').length
  const scoredTotal = passed + failed + warnings
  const scorePct =
    scoredTotal === 0 ? 100 : Math.round(((passed + warnings * 0.5) / scoredTotal) * 100)

  return {
    checked_at: new Date().toISOString(),
    modes,
    passed,
    failed,
    warnings,
    skipped,
    total: checks.length,
    score_pct: scorePct,
    verdict: failed === 0 ? 'passed' : 'failed',
    checks,
  }
}

export function registerSandboxVerifyService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')
  registry.register(AI_SANDBOX_VERIFY_SPEC, async (ctx) => {
    const dirFlag = getStringFlag(ctx.flags, 'dir')
    const sandboxUrl = getStringFlag(ctx.flags, 'sandbox-url')?.trim()
    const appUrl = getStringFlag(ctx.flags, 'app-url')?.trim()
    const apiKey = getStringFlag(ctx.flags, 'api-key')?.trim() ?? process.env.SANDBOX_API_KEY?.trim()
    const timeoutRaw = Number(getStringFlag(ctx.flags, 'timeout-ms') ?? '15000')
    const timeoutMs =
      Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 120_000
        ? Math.floor(timeoutRaw)
        : 15_000

    if (sandboxUrl && !/^https?:\/\//i.test(sandboxUrl)) {
      throw new CliExecutionError({
        code: 'INVALID_SANDBOX_URL',
        category: 'args',
        reason: `--sandbox-url must start with http:// or https:// (got "${sandboxUrl}").`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (appUrl && !/^https?:\/\//i.test(appUrl)) {
      throw new CliExecutionError({
        code: 'INVALID_APP_URL',
        category: 'args',
        reason: `--app-url must start with http:// or https:// (got "${appUrl}").`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const runLocal = Boolean(dirFlag) || (!sandboxUrl && !appUrl)
    const modes: Array<'local' | 'sandbox' | 'app'> = []
    const checks: SandboxVerifyCheck[] = []

    if (runLocal) {
      modes.push('local')
      const targetDir = resolve(ctx.cwd, dirFlag ?? '.')
      checks.push(...(await runLocalAgentSandboxAudit(targetDir)))
    }
    if (sandboxUrl) {
      modes.push('sandbox')
      checks.push(...(await runLiveSandboxProbes(sandboxUrl, apiKey, timeoutMs)))
    }
    if (appUrl) {
      modes.push('app')
      checks.push(...(await runLiveAppAgentProbes(appUrl, timeoutMs)))
    }

    const report = buildSandboxVerifyReport(modes, checks)
    const notices = checks
      .filter((c) => c.status === 'warn' || c.status === 'failed')
      .map((c) => `[${c.id}:${c.status}] ${c.title} — ${c.detail}`)

    if (report.verdict === 'failed') {
      return gateFailedResult(
        AI_SANDBOX_VERIFY_SPEC.id,
        report,
        `${report.failed} Agent/Sandbox verification check(s) failed (score ${report.score_pct}%).`,
        'SANDBOX_VERIFY_FAILED',
        notices[0],
      )
    }

    return okResult(AI_SANDBOX_VERIFY_SPEC.id, report, {
      verdict: 'passed',
      notices,
    })
  }, { service: 'console', owner: 'builtin' })
}
