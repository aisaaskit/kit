import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AppGraphSchema, EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { getArrayFlag, getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { resolveOptionalConsoleCredentials } from '../../../core/console-client.js'
import {
  CliExecutionError,
  gateFailedResult,
  okResult,
  withNormalizedCheckStatus,
  type CommandResult,
} from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { resolveConfigDir } from '../../../core/paths.js'
import type { CommandContext } from '../../../core/registry.js'
import { parseYaml } from '../../../core/yaml.js'
import { runBusinessJourney } from '../business-journey.js'
import {
  MAX_ARTIFACT_BYTES,
  uploadArtifactToDashboard,
  uploadLocalFileArtifact,
} from '../../ops/artifacts.js'
import type { VerificationScope } from '../qa-billing.js'
import { compileAppGraph, diffAppGraphs, fetchLatestGraphFromDashboard } from '../graph.js'
import { auditHtmlDocument, auditProjectSeoGeo } from '../seo-audit.js'
import {
  DEFAULT_DESKTOP_VIEWPORT,
  type BrowserAuditPageTarget,
  type MachineEndpointCheckResult,
  type McpComplianceReport,
  type PlaywrightWalkthroughResult,
  type SampleDynamicPagesResult,
  type ServeDistFreshnessResult,
  type WalkthroughArtifactUploadReceipt,
  type YamlJourneyExecutionResult,
  type YamlJourneyStepResult,
} from './types.js'
import { QA_WALKTHROUGH_SPEC } from './specs.js'
import {
  classifyAppGraphPages,
  detectDeclaredProjectCapabilities,
  fetchWithTransientRetry,
  formatSmokeNetworkCause,
  inferSmokeTargetEnvFromUrl,
  mapWithConcurrency,
  normalizeRoutePath,
  parseWalkthroughRoutes,
  resolveAppPagesForBrowserAudit,
  resolveAuthAppGraphPages,
  resolveQaProjectDir,
  resolveSmokeTargetUrl,
  sampleDynamicAuditPages,
} from './shared.js'
import { ensureFreshDistForServe, withEphemeralLocalServer } from './server.js'
import { mergeVisualWarnings } from './visual.js'
import { persistProjectEvidenceReceipt } from '../evidence-receipt.js'
import {
  applyPrivateAppRouteSmokeExemptions,
  checkMachineAndVerificationEndpoints,
  discoverMachineAndVerificationEndpoints,
  robotsPolicy,
} from './smoke.js'
import { runMcpComplianceProbe } from './mcp.js'
import {
  canResolvePlaywrightFromProject,
  detectSystemChromiumPath,
  parseBeforeClickSelectors,
  parseBeforeWaitMs,
  parseViewport,
  parseWalkthroughTimeoutMs,
  summarizeBeforeClickActions,
} from './walkthrough-browser.js'
import { runPlaywrightWalkthrough } from './walkthrough-runner.js'

const JOURNEY_ERROR_PRIORITY_RE = /AssertionError|Error:|Expected\b|Received\b|\bFAIL\b|✗/i

const JOURNEY_SOURCE_ECHO_RE = /^throw\s+new\b/i

const JOURNEY_NOISE_LINE_RE =
  /^(?:Node\.js v\d+|at\s+|\}|\{|\]|\[|\^+|generatedMessage:|operator:|code:\s*'ERR_)/i

export function extractJourneyFailureSnippet(opts: {
  stderr?: string
  stdout?: string
  killed?: boolean
  signal?: string | null
  message?: string
}): string {
  const toLines = (raw?: string): string[] =>
    (raw ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)

  const stderrLines = toLines(opts.stderr)
  const stdoutLines = toLines(opts.stdout)

  const pickPriority = (lines: string[]): string[] => {
    const matched = lines.filter((line) => JOURNEY_ERROR_PRIORITY_RE.test(line))
    if (matched.length === 0) return []
    const nonEcho = matched.filter((line) => !JOURNEY_SOURCE_ECHO_RE.test(line))
    const pool = nonEcho.length > 0 ? nonEcho : matched
    const unique: string[] = []
    for (const line of pool) {
      if (!unique.includes(line)) unique.push(line)
    }
    return unique.slice(0, 2)
  }

  const prioritizedStderr = pickPriority(stderrLines)
  if (prioritizedStderr.length > 0) {
    return prioritizedStderr.join(' | ').slice(0, 240)
  }

  const prioritizedStdout = pickPriority(stdoutLines)
  if (prioritizedStdout.length > 0) {
    return prioritizedStdout.join(' | ').slice(0, 240)
  }

  const cleanStderr = stderrLines.filter((line) => !JOURNEY_NOISE_LINE_RE.test(line))
  if (cleanStderr.length > 0) {
    return cleanStderr.slice(-2).join(' | ').slice(0, 240)
  }
  if (stderrLines.length > 0) {
    return stderrLines.slice(-2).join(' | ').slice(0, 240)
  }

  const cleanStdout = stdoutLines.filter((line) => !JOURNEY_NOISE_LINE_RE.test(line))
  if (cleanStdout.length > 0) {
    return cleanStdout.slice(-2).join(' | ').slice(0, 240)
  }
  if (stdoutLines.length > 0) {
    return stdoutLines.slice(-2).join(' | ').slice(0, 240)
  }

  if (opts.killed && opts.signal) {
    return `Process killed (${opts.signal})`.slice(0, 240)
  }
  const firstLine = typeof opts.message === 'string' ? (opts.message.trim().split(/\r?\n/)[0] ?? '') : ''
  return firstLine.slice(0, 240)
}

function countVisibleWordsFromHtml(html: string): number {
  const visibleText = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?(?:span|a|strong|em|b|i|code|mark|small|sub|sup|abbr|cite|u|s)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return visibleText ? visibleText.split(/\s+/).filter(Boolean).length : 0
}

export async function executeYamlJourneySteps(
  baseUrl: string,
  rawSteps: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<YamlJourneyExecutionResult> {
  const stepEntries = Array.isArray(rawSteps)
    ? rawSteps.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    : []
  if (stepEntries.length === 0) {
    return {
      passed: true,
      steps_executed: 0,
      steps_passed: 0,
      steps: [],
      detail: 'All journey target nodes verified in AppGraph (no executable steps defined)',
    }
  }

  const baseOrigin = new URL(baseUrl).origin
  const results: YamlJourneyStepResult[] = []

  for (let i = 0; i < stepEntries.length; i++) {
    const step = stepEntries[i]!
    const action = String(step.action ?? '').trim().toLowerCase()
    const expectObj =
      step.expect && typeof step.expect === 'object'
        ? (step.expect as Record<string, unknown>)
        : {}

    if (action === 'visit') {
      const stepPath = normalizeRoutePath(String(step.path ?? '/'))
      const targetUrl = new URL(stepPath, baseOrigin)
      if (!targetUrl.searchParams.has('utm_source')) {
        targetUrl.searchParams.set('utm_source', 'qa')
      }
      try {
        const res = await fetchImpl(targetUrl.toString(), {
          method: 'GET',
          headers: { 'X-AISaaS-QA': '1' },
          signal: AbortSignal.timeout(15_000),
        })
        const html = await res.text()
        const issues: string[] = []
        const expectedStatus = typeof expectObj.status === 'number' ? expectObj.status : undefined
        if (expectedStatus !== undefined) {
          if (res.status !== expectedStatus) {
            issues.push(`expected HTTP ${expectedStatus}, got ${res.status}`)
          }
        } else if (res.status < 200 || res.status >= 400) {
          issues.push(`expected HTTP 2xx/3xx, got ${res.status}`)
        }
        if (typeof expectObj.h1_count === 'number') {
          const h1Count = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? []).length
          if (h1Count !== expectObj.h1_count) {
            issues.push(`expected h1_count=${expectObj.h1_count}, got ${h1Count}`)
          }
        }
        if (typeof expectObj.ssr_words_min === 'number') {
          const words = countVisibleWordsFromHtml(html)
          if (words < expectObj.ssr_words_min) {
            issues.push(`expected ssr_words_min>=${expectObj.ssr_words_min}, got ${words}`)
          }
        }
        results.push({
          index: i + 1,
          action: 'visit',
          target: stepPath,
          passed: issues.length === 0,
          status: res.status,
          detail:
            issues.length === 0
              ? `visit ${stepPath} -> HTTP ${res.status}`
              : `Step ${i + 1} (visit ${stepPath}) failed: ${issues.join('; ')}`,
        })
      } catch (err) {
        results.push({
          index: i + 1,
          action: 'visit',
          target: stepPath,
          passed: false,
          detail: `Step ${i + 1} (visit ${stepPath}) network error: ${formatSmokeNetworkCause(err)}`,
        })
      }
    } else if (action === 'submit') {
      const endpoint = normalizeRoutePath(String(step.endpoint ?? step.path ?? '/'))
      const method = String(step.method ?? 'POST').trim().toUpperCase()
      const rawBody =
        step.body !== undefined && step.body !== null
          ? step.body
          : step.payload !== undefined && step.payload !== null
            ? step.payload
            : step.sample_payload !== undefined && step.sample_payload !== null
              ? step.sample_payload
              : undefined
      const hasExplicitBody = rawBody !== undefined
      const bodyPayload = hasExplicitBody
        ? typeof rawBody === 'string'
          ? rawBody
          : JSON.stringify(rawBody)
        : JSON.stringify({})
      const targetUrl = new URL(endpoint, baseOrigin)
      if (!targetUrl.searchParams.has('utm_source')) {
        targetUrl.searchParams.set('utm_source', 'qa')
      }
      try {
        const res = await fetchImpl(targetUrl.toString(), {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-AISaaS-QA': '1',
          },
          ...(method !== 'GET' && method !== 'HEAD' ? { body: bodyPayload } : {}),
          signal: AbortSignal.timeout(15_000),
        })
        const expectedStatus = typeof expectObj.status === 'number' ? expectObj.status : undefined
        let passed = true
        let failMsg = ''
        if (expectedStatus !== undefined) {
          if (res.status !== expectedStatus) {
            passed = false
            failMsg =
              !hasExplicitBody && res.status === 400
                ? `expected HTTP ${expectedStatus}, got 400 (no body/payload defined in journey YAML — add payload or body to this submit step)`
                : `expected HTTP ${expectedStatus}, got ${res.status}`
          }
        } else if (res.status < 200 || res.status >= 300) {
          passed = false
          failMsg = `expected HTTP 2xx, got ${res.status}`
        }
        results.push({
          index: i + 1,
          action: 'submit',
          target: endpoint,
          passed,
          status: res.status,
          detail: passed
            ? `submit ${method} ${endpoint} -> HTTP ${res.status}`
            : `Step ${i + 1} (submit ${method} ${endpoint}) failed: ${failMsg}`,
        })
      } catch (err) {
        results.push({
          index: i + 1,
          action: 'submit',
          target: endpoint,
          passed: false,
          detail: `Step ${i + 1} (submit ${method} ${endpoint}) network error: ${formatSmokeNetworkCause(err)}`,
        })
      }
    } else {
      results.push({
        index: i + 1,
        action: action || 'unknown',
        target: String(step.path ?? step.endpoint ?? ''),
        passed: true,
        detail: `Step ${i + 1} (${action || 'unknown'}) skipped`,
      })
    }
  }

  const stepsPassed = results.filter((r) => r.passed).length
  const failedSteps = results.filter((r) => !r.passed)
  const detail =
    failedSteps.length === 0
      ? `Executed ${results.length}/${results.length} journey step(s) (${results.map((r) => `${r.action} ${r.target}`).join(', ')})`
      : failedSteps.map((f) => f.detail).join('; ')

  return {
    passed: failedSteps.length === 0,
    steps_executed: results.length,
    steps_passed: stepsPassed,
    steps: results,
    detail,
  }
}

function formatWalkthroughFailureReason(params: {
  journeys: Array<{ id: string; status: string; detail: string }>
  missingBrowserEvidence: boolean
  browserEvidence?: PlaywrightWalkthroughResult
}): string {
  const failedJourneys = params.journeys.filter((j) => j.status === 'failed')
  const parts: string[] = []
  for (const j of failedJourneys.slice(0, 4)) {
    const conciseDetail = j.detail.replace(/\s+/g, ' ').trim().slice(0, 180)
    parts.push(`${j.id}: ${conciseDetail}`)
  }
  if (failedJourneys.length > 4) {
    parts.push(`+${failedJourneys.length - 4} more failure(s)`)
  }
  if (params.missingBrowserEvidence && params.browserEvidence && !params.browserEvidence.available) {
    parts.push(`browser evidence missing (${params.browserEvidence.reason})`)
  }
  if (parts.length === 0) {
    return 'Walkthrough checks failed or browser evidence missing.'
  }
  return `Walkthrough failed (${failedJourneys.length || 1} check(s)): ${parts.join(' | ')}`.slice(0, 600)
}

export function selectPriorityWalkthroughScreenshots(
  browserEvidence: PlaywrightWalkthroughResult | undefined,
  maxCount = 8,
  existsFn: (p: string) => boolean = existsSync,
): string[] {
  if (!browserEvidence || !browserEvidence.available || maxCount <= 0) {
    return []
  }

  const ordered: string[] = []
  const seen = new Set<string>()
  const addCandidate = (p: string | undefined) => {
    if (!p || seen.has(p)) return
    if (!existsFn(p)) return
    seen.add(p)
    ordered.push(p)
  }

  const pages = Array.isArray(browserEvidence.pages) ? browserEvidence.pages : []

  // Tier 1: Failed pages first (interleave desktop + mobile screenshot so mobile failures are preserved)
  for (const page of pages) {
    if (page.verdict === 'failed') {
      addCandidate(page.screenshot_path)
      addCandidate(page.mobile_screenshot_path)
    }
  }

  // Tier 2: Homepage (/) and copilot routes (interleave desktop + mobile)
  for (const page of pages) {
    if (page.path === '/' || /copilot/i.test(page.path)) {
      addCandidate(page.screenshot_path)
      addCandidate(page.mobile_screenshot_path)
    }
  }

  // Tier 3: Remaining audited pages (interleave desktop + mobile)
  for (const page of pages) {
    addCandidate(page.screenshot_path)
    addCandidate(page.mobile_screenshot_path)
  }

  // Tier 4: Primary & remaining screenshots from browserEvidence
  addCandidate(browserEvidence.screenshot_path)
  addCandidate(browserEvidence.mobile_screenshot_path)
  for (const sp of browserEvidence.screenshots) {
    addCandidate(sp)
  }

  return ordered.slice(0, maxCount)
}

const WALKTHROUGH_ARTIFACT_REDACTION_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { re: /\bsk(?:-[A-Za-z0-9_-]{6,}|_(?:live|test)_[A-Za-z0-9_-]{6,})\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bpdl_[A-Za-z0-9_-]{4,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bwhsec_[A-Za-z0-9_-]{4,}\b/g, replacement: '[REDACTED_SECRET]' },
  { re: /\b(?:aisaas_session|mp|session_token|access_token)=[^;\s"'&]+/gi, replacement: '[REDACTED_COOKIE]' },
  { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' },
]

const WALKTHROUGH_SENSITIVE_KEY_RE =
  /^(?:authorization|cookie|set-cookie|auth_?cookie|x-api-key|api_?key|access_?token|refresh_?token|secret|client_secret|webhook_secret|password|bearer_token|token)$/i

function redactWalkthroughText(input: string, counter: { count: number }): string {
  let out = input
  for (const { re, replacement } of WALKTHROUGH_ARTIFACT_REDACTION_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, () => {
      counter.count += 1
      return replacement
    })
  }
  return out
}

function redactWalkthroughArtifactValue<T>(value: T, counter: { count: number }): T {
  if (typeof value === 'string') {
    return redactWalkthroughText(value, counter) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactWalkthroughArtifactValue(item, counter)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (WALKTHROUGH_SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
        const redacted = redactWalkthroughText(v, counter)
        if (redacted === v) {
          counter.count += 1
          out[k] = '[REDACTED]'
        } else {
          out[k] = redacted
        }
      } else {
        out[k] = redactWalkthroughArtifactValue(v, counter)
      }
    }
    return out as T
  }
  return value
}

function readScopedWalkthroughAuthJson(
  envName: 'sandbox' | 'production',
): { dashboardUrl?: string; token?: string } {
  const authPath = join(resolveConfigDir(), 'auth.json')
  if (!existsSync(authPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, unknown>
    const profiles =
      parsed.profiles && typeof parsed.profiles === 'object'
        ? (parsed.profiles as Record<string, unknown>)
        : undefined
    const scoped =
      (profiles?.[envName] && typeof profiles[envName] === 'object'
        ? (profiles[envName] as Record<string, unknown>)
        : undefined) ??
      (parsed[envName] && typeof parsed[envName] === 'object'
        ? (parsed[envName] as Record<string, unknown>)
        : undefined)
    if (!scoped) return {}
    const pick = (keys: string[]): string | undefined => {
      for (const k of keys) {
        const v = scoped[k]
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
      return undefined
    }
    return {
      dashboardUrl: pick(['console_url', 'dashboard_url', 'control_url', 'url', 'dashboardUrl']),
      token: pick(['token', 'api_token', 'access_token', 'control_token', 'apiToken']),
    }
  } catch {
    return {}
  }
}

/**
 * Strictly resolve Console credentials for walkthrough artifact upload.
 * NEVER resolves remote credentials for `local`, NEVER silently falls back from `sandbox` to `production`,
 * and rejects mismatched `--console-env`.
 */
function resolveWalkthroughControlCredentials(
  targetEnv: TargetEnv,
  explicitConsoleEnv?: 'sandbox' | 'production',
): {
  dashboardUrl?: string
  token?: string
} {
  if (targetEnv !== 'sandbox' && targetEnv !== 'production') {
    return {}
  }
  if (explicitConsoleEnv && explicitConsoleEnv !== targetEnv) {
    return {}
  }
  // 1. Strict Console client resolution with explicit consoleEnv (disables sandbox->production fallback).
  const strictClient = resolveOptionalConsoleCredentials(targetEnv, {
    consoleEnv: targetEnv,
  })
  if (strictClient.dashboardUrl && strictClient.token) {
    return strictClient
  }
  // 2. Strictly scoped auth.json profile for this exact env (never top-level/production fallback).
  const authJsonScoped = readScopedWalkthroughAuthJson(targetEnv)
  if (authJsonScoped.dashboardUrl && authJsonScoped.token) {
    return authJsonScoped
  }
  return {}
}

function readWalkthroughBuildDigest(dir: string, env: TargetEnv): string | null {
  const candidates = [
    resolve(dir, '.aisaas', 'state', `build-proof-${env}.json`),
    resolve(dir, '.aisaas', 'state', 'build-proof.json'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      if (filePath.endsWith('build-proof.json') && typeof parsed.env === 'string' && parsed.env !== env) {
        continue
      }
      const digest =
        typeof parsed.build_proof_digest === 'string'
          ? parsed.build_proof_digest.trim()
          : typeof parsed.artifact_digest === 'string'
            ? parsed.artifact_digest.trim()
            : ''
      if (digest) return digest
    } catch {
      // ignore malformed build-proof
    }
  }
  return null
}

function resolveWalkthroughMatchedReleaseId(
  dir: string,
  projectId: string,
  env: TargetEnv,
  urlArg?: string,
): string | null {
  if (env !== 'sandbox' && env !== 'production') return null
  const targetOrigin = (() => {
    if (!urlArg) return null
    try {
      return new URL(urlArg).origin.toLowerCase()
    } catch {
      return null
    }
  })()
  const candidates = [
    resolve(dir, '.aisaas', 'state', 'releases.json'),
    resolve(dir, '.aisaas', 'releases.json'),
  ]
  const matched: Array<{ release_id: string; ts: number; originMatch: boolean }> = []
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown[] }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const recEnv = String(rec.env ?? rec.environment ?? '').trim().toLowerCase()
        const normEnv = recEnv === 'prod' ? 'production' : recEnv
        if (normEnv !== env) continue
        if (rec.ok === false || rec.deployed === false || rec.simulated === true || rec.dry_run === true) continue
        const status = String(rec.status ?? '').trim().toLowerCase()
        if (['failed', 'fail', 'error', 'aborted', 'canceled', 'cancelled', 'rolled_back'].includes(status)) continue
        const recProjectId = typeof rec.project_id === 'string' ? rec.project_id.trim() : ''
        if (recProjectId && projectId && recProjectId !== projectId) continue
        const releaseId = typeof rec.release_id === 'string' ? rec.release_id.trim() : ''
        if (!releaseId) continue
        const rawUrl =
          typeof rec.deployed_url === 'string'
            ? rec.deployed_url
            : typeof rec.url === 'string'
              ? rec.url
              : typeof rec.site_url === 'string'
                ? rec.site_url
                : ''
        let originMatch = false
        if (targetOrigin && rawUrl) {
          try {
            originMatch = new URL(rawUrl).origin.toLowerCase() === targetOrigin
          } catch {
            originMatch = false
          }
        }
        const tsRaw =
          typeof rec.deployed_at === 'string'
            ? rec.deployed_at
            : typeof rec.created_at === 'string'
              ? rec.created_at
              : ''
        const ts = tsRaw && Number.isFinite(Date.parse(tsRaw)) ? Date.parse(tsRaw) : 0
        matched.push({ release_id: releaseId, ts, originMatch })
      }
    } catch {
      // ignore malformed releases.json
    }
  }
  if (matched.length === 0) return null
  matched.sort((a, b) => Number(b.originMatch) - Number(a.originMatch) || b.ts - a.ts)
  return matched[0]!.release_id
}

export async function handleQaWalkthrough(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolveQaProjectDir(ctx)
  const affectedBy = getStringFlag(ctx.flags, 'affected-by')
  const explicitUrlArg = getStringFlag(ctx.flags, 'url')
  const appFlag = getStringFlag(ctx.flags, 'project') ?? ctx.project
  const browserFlag = getBooleanFlag(ctx.flags, 'browser')
  const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
  const sampleDynamicFlag = getBooleanFlag(ctx.flags, 'sample-dynamic')
  const keyPagesFlag = getBooleanFlag(ctx.flags, 'key-pages')
  const routesFlagProvided =
    ctx.flags.routes !== undefined ||
    ctx.flags.route !== undefined ||
    ctx.flags.paths !== undefined ||
    ctx.flags.path !== undefined
  const parsedRoutes = parseWalkthroughRoutes([
    ...getArrayFlag(ctx.flags, 'routes'),
    ...getArrayFlag(ctx.flags, 'route'),
    ...getArrayFlag(ctx.flags, 'paths'),
    ...getArrayFlag(ctx.flags, 'path'),
  ])
  if (routesFlagProvided && parsedRoutes.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_ROUTES',
      category: 'args',
      reason: '--routes / --paths requires at least one non-empty route path (e.g. --paths /copilot,/pricing).',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const selectedRoutes = parsedRoutes.length > 0 ? parsedRoutes : undefined
  const serveFlag = getBooleanFlag(ctx.flags, 'serve')
  const skipBusinessJourneyFlag = getBooleanFlag(ctx.flags, 'skip-business-journey')
  const skipMcpProbeFlag = getBooleanFlag(ctx.flags, 'skip-mcp-probe')
  const skipZeroJsFlag = getBooleanFlag(ctx.flags, 'skip-zero-js')
  const authCookieFlag = getStringFlag(ctx.flags, 'auth-cookie')?.trim() || undefined
  const authSessionFlag = getBooleanFlag(ctx.flags, 'auth-session')
  const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
  const resolvedEnvUrl =
    !explicitUrlArg && !serveFlag && (ctx.env === 'sandbox' || ctx.env === 'production')
      ? resolveSmokeTargetUrl(dir, ctx.env, appFlag)
      : undefined
  const urlArg = explicitUrlArg ?? resolvedEnvUrl?.url
  const screenshotDirArg = getStringFlag(ctx.flags, 'screenshot-dir')
  const screenshotsDirArg = getStringFlag(ctx.flags, 'screenshots-dir')
  const viewportArg = getStringFlag(ctx.flags, 'viewport')
  const beforeClicks = parseBeforeClickSelectors(getArrayFlag(ctx.flags, 'before-click'))
  const beforeWaitMs = parseBeforeWaitMs(getStringFlag(ctx.flags, 'before-wait-ms'))
  const timeoutMs = parseWalkthroughTimeoutMs(getStringFlag(ctx.flags, 'timeout-ms'))

  const journey = getStringFlag(ctx.flags, 'journey')
  const isYamlJourneyFilter = Boolean(
    journey &&
      (journey.endsWith('.yaml') ||
        journey.endsWith('.yml') ||
        (!journey.includes('/') && !journey.endsWith('.mjs') && existsSync(resolve(dir, '.aisaas', 'journeys', `${journey}.yaml`)))),
  )
  const isBusinessScriptJourney = ctx.flags.journey !== undefined && !isYamlJourneyFilter
  const parsedJourneyUrl = urlArg ? new URL(urlArg) : null
  const isLocalJourneyHost = Boolean(
    parsedJourneyUrl && ['localhost', '127.0.0.1', '[::1]'].includes(parsedJourneyUrl.hostname),
  )
  const isSandboxJourneyHost = Boolean(
    ctx.env === 'sandbox' &&
      parsedJourneyUrl &&
      parsedJourneyUrl.hostname.endsWith('.workers.dev') &&
      /(?:^|-)sandbox(?:\.|$)/i.test(parsedJourneyUrl.hostname),
  )
  if (
    isBusinessScriptJourney &&
    (!journey ||
      !browserFlag ||
      (!urlArg && !serveFlag) ||
      (urlArg && !isLocalJourneyHost && !isSandboxJourneyHost) ||
      (ctx.env && ctx.env !== 'local' && !isSandboxJourneyHost))
  ) {
    throw new CliExecutionError({
      code: 'INVALID_JOURNEY_TARGET',
      category: 'args',
      reason:
        '--journey tests/business.mjs requires --browser and a local --url (or --serve), or --env sandbox with a *-sandbox.*.workers.dev URL.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (browserFlag && !urlArg && !serveFlag) {
    throw new CliExecutionError({
      code: 'MISSING_WALKTHROUGH_URL',
      category: 'args',
      reason: 'project qa walkthrough --browser requires --url <url> or --serve.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const viewport = viewportArg ? parseViewport(viewportArg) : { ...DEFAULT_DESKTOP_VIEWPORT }

  const headGraph = compileAppGraph(dir)
  let affectedNodeIds: string[] = headGraph.nodes.map((n) => n.id)

  if (affectedBy) {
    let baseGraph
    if (affectedBy === 'latest' || affectedBy === 'remote') {
      const remoteEnv = ctx.env ?? 'production'
      const projectOverride = getStringFlag(ctx.flags, 'project') ?? ctx.project ?? headGraph.project_id
      baseGraph = await fetchLatestGraphFromDashboard(projectOverride, remoteEnv, { projectDir: dir })
      if (!baseGraph) {
        throw new CliExecutionError({
          code: 'AFFECTED_BY_NOT_FOUND',
          category: 'remote',
          reason: `Could not fetch latest baseline AppGraph for "${projectOverride}" (${remoteEnv}) from AISaaS Console.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Push an initial baseline first via \`aisaaskit project graph push --env ${remoteEnv}\` or pass a local base-graph.json path.`,
        })
      }
    } else {
      const basePath = resolve(ctx.cwd, affectedBy)
      if (!existsSync(basePath)) {
        throw new CliExecutionError({
          code: 'AFFECTED_BY_NOT_FOUND',
          category: 'args',
          reason: `--affected-by path "${affectedBy}" not found.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      baseGraph = AppGraphSchema.parse(JSON.parse(readFileSync(basePath, 'utf8')))
    }
    const diff = diffAppGraphs(baseGraph, headGraph)
    affectedNodeIds = diff.affected_node_ids
  }

  // Discover journeys under .aisaas/journeys/
  const journeysDir = resolve(dir, '.aisaas', 'journeys')
  const journeys: Array<{
    id: string
    target_nodes: string[]
    status: 'passed' | 'failed' | 'skipped'
    detail: string
    steps?: YamlJourneyStepResult[]
    exit_code?: number | null
    stderr_tail?: string
    stdout_tail?: string
  }> = []
  const executableYamlJourneys: Array<{
    id: string
    targetNodes: string[]
    steps: unknown
  }> = []
  const hasLiveTarget = Boolean(urlArg || serveFlag)
  if (existsSync(journeysDir)) {
    for (const f of readdirSync(journeysDir).filter((x) => x.endsWith('.yaml') || x.endsWith('.yml')).sort()) {
      const parsed = parseYaml(readFileSync(join(journeysDir, f), 'utf8'))
      const jId = String(parsed.id ?? f.replace(/\.(yaml|yml)$/, ''))
      if (isYamlJourneyFilter && journey) {
        const stem = f.replace(/\.(yaml|yml)$/, '')
        const matchesYaml =
          jId === journey ||
          f === journey ||
          stem === journey ||
          resolve(dir, journey) === resolve(journeysDir, f)
        if (!matchesYaml) continue
      }
      const targetNodes = Array.isArray(parsed.graph_node_ids)
        ? parsed.graph_node_ids.map(String)
        : ['page:/']
      const inScope = !affectedBy || targetNodes.some((id) => affectedNodeIds.includes(id))
      if (!inScope) {
        journeys.push({ id: jId, target_nodes: targetNodes, status: 'skipped', detail: 'Not affected by diff' })
        continue
      }
      // Static AppGraph node verification
      const missingNodes = targetNodes.filter((id) => !headGraph.nodes.some((n) => n.id === id))
      if (missingNodes.length > 0) {
        journeys.push({
          id: jId,
          target_nodes: targetNodes,
          status: 'failed',
          detail: `Missing graph nodes: ${missingNodes.join(', ')}`,
        })
      } else if (hasLiveTarget && (!selectedRoutes || isYamlJourneyFilter)) {
        executableYamlJourneys.push({
          id: jId,
          targetNodes,
          steps: parsed.steps,
        })
      } else if (hasLiveTarget && selectedRoutes) {
        journeys.push({
          id: jId,
          target_nodes: targetNodes,
          status: 'passed',
          detail: 'AppGraph nodes verified (live step execution skipped due to --routes scope)',
        })
      } else {
        journeys.push({
          id: jId,
          target_nodes: targetNodes,
          status: 'passed',
          detail: 'AppGraph nodes verified (static-only; pass --serve or --url to execute steps)',
        })
      }
    }
  }

  // Include SEO/GEO static verification unless --url is passed without --dir outside an AISaaS project
  const explicitDirProvided = Boolean(
    getStringFlag(ctx.flags, 'dir') ||
      ctx.project ||
      getStringFlag(ctx.flags, 'project'),
  )
  const hasLocalProjectMarkers =
    existsSync(resolve(dir, 'aisaas.config.ts')) ||
    existsSync(resolve(dir, 'wrangler.jsonc')) ||
    existsSync(resolve(dir, 'wrangler.toml')) ||
    existsSync(resolve(dir, 'wrangler.json')) ||
    existsSync(resolve(dir, 'package.json'))
  const skipLocalStaticGuard = Boolean(
    urlArg && !explicitDirProvided && !hasLocalProjectMarkers,
  )
  if (skipLocalStaticGuard) {
    journeys.push({
      id: 'seo-geo-static-guard',
      target_nodes: ['page:/'],
      status: 'skipped',
      detail:
        'Skipped local static SEO/GEO guard (--url passed without --dir outside an AISaaS project directory)',
    })
  } else {
    const seoAudit = auditProjectSeoGeo(dir)
    const failedSeoIds = seoAudit.checks.filter((c) => !c.passed).map((c) => c.id)
    journeys.push({
      id: 'seo-geo-static-guard',
      target_nodes: ['page:/'],
      status: seoAudit.passed ? 'passed' : 'failed',
      detail: seoAudit.passed
        ? `All ${seoAudit.total} SEO/GEO static guards passed`
        : `${seoAudit.failed_count} SEO/GEO guard(s) failed (${failedSeoIds.join(', ')})`,
    })
  }

  const evidenceRefs = [`graph:${headGraph.graph_digest.slice(0, 12)}`]
  let browserEvidence: PlaywrightWalkthroughResult | undefined
  let machineEndpointChecks: MachineEndpointCheckResult[] | undefined
  let mcpProbeReport: McpComplianceReport | undefined
  let effectiveAuthCookieUsed: string | undefined
  const declaredCapabilities = detectDeclaredProjectCapabilities(dir)
  const classifiedAllPages =
    !selectedRoutes && (allPagesFlag || sampleDynamicFlag)
      ? classifyAppGraphPages(dir, headGraph)
      : undefined
  let sampledDynamicResult: SampleDynamicPagesResult | undefined

  const runLiveChecks = async (effectiveBaseUrl: string, ephemeralAuthCookie?: string) => {
    const effectiveAuthCookie = authCookieFlag ?? ephemeralAuthCookie
    if (effectiveAuthCookie) {
      effectiveAuthCookieUsed = effectiveAuthCookie
    }
    const tagged = new URL(effectiveBaseUrl)
    if (!tagged.searchParams.has('utm_source')) {
      tagged.searchParams.set('utm_source', 'qa')
    }
    if (selectedRoutes) {
      const baseOrigin = tagged.origin
      const smokeResults = await mapWithConcurrency(selectedRoutes, 4, async (relPath) => {
        const routeUrl = new URL(relPath, baseOrigin)
        if (!routeUrl.searchParams.has('utm_source')) {
          routeUrl.searchParams.set('utm_source', 'qa')
        }
        try {
          const res = await fetchWithTransientRetry(
            routeUrl.toString(),
            { headers: { 'X-AISaaS-QA': '1' } },
            { timeoutMs },
          )
          const routePolicy = robotsPolicy(
            routeUrl.toString(),
            ctx.env ?? (serveFlag ? 'local' : inferSmokeTargetEnvFromUrl(routeUrl.toString(), dir)),
          )
          const smoke = applyPrivateAppRouteSmokeExemptions(
            auditHtmlDocument(await res.text(), {
              url: routeUrl.toString(),
              statusCode: res.status,
              robotsHeader: res.headers.get('x-robots-tag'),
              ...routePolicy,
            }),
            routeUrl.toString(),
            { requireNoindex: routePolicy.requireNoindex },
          )
          return { path: relPath, smoke }
        } catch (err) {
          const cause = formatSmokeNetworkCause(err)
          return {
            path: relPath,
            smoke: {
              url: routeUrl.toString(),
              status_code: 0,
              passed: false,
              checks: [
                {
                  id: 'smoke.fetch',
                  passed: false,
                  severity: 'error' as const,
                  message: `Network error fetching ${routeUrl.toString()}: ${cause}`,
                },
              ],
              metrics: {
                title: '',
                title_length: 0,
                canonical: null,
                noindex: false,
                ssr_word_count: 0,
                faq_jsonld_count: 0,
              },
            },
          }
        }
      })
      const allSmokePassed = smokeResults.every((r) => r.smoke.passed)
      const smokeFailures = smokeResults
        .filter((r) => !r.smoke.passed)
        .flatMap((r) =>
          r.smoke.checks.filter((c) => !c.passed).map((c) => `[${r.path}] ${c.message}`),
        )
      journeys.push({
        id: 'live-smoke',
        target_nodes: selectedRoutes.map((r) => `page:${r}`),
        status: allSmokePassed ? 'passed' : 'failed',
        detail: allSmokePassed
          ? `Live smoke passed (${selectedRoutes.length} route(s): ${selectedRoutes.join(', ')})`
          : smokeFailures.join('; '),
      })
    } else {
      try {
        const res = await fetchWithTransientRetry(
          tagged.toString(),
          { headers: { 'X-AISaaS-QA': '1' } },
          { timeoutMs },
        )
        const singlePolicy = robotsPolicy(
          tagged.toString(),
          ctx.env ?? (serveFlag ? 'local' : inferSmokeTargetEnvFromUrl(tagged.toString(), dir)),
        )
        const smoke = applyPrivateAppRouteSmokeExemptions(
          auditHtmlDocument(await res.text(), {
            url: tagged.toString(),
            statusCode: res.status,
            robotsHeader: res.headers.get('x-robots-tag'),
            ...singlePolicy,
          }),
          tagged.toString(),
          { requireNoindex: singlePolicy.requireNoindex },
        )
        journeys.push({
          id: 'live-smoke',
          target_nodes: ['page:/'],
          status: smoke.passed ? 'passed' : 'failed',
          detail: smoke.passed ? 'Live smoke passed' : smoke.checks.filter((c) => !c.passed).map((c) => c.message).join('; '),
        })
      } catch (err) {
        const cause = formatSmokeNetworkCause(err)
        journeys.push({
          id: 'live-smoke',
          target_nodes: ['page:/'],
          status: 'failed',
          detail: `Network error fetching ${tagged.toString()}: ${cause}`,
        })
      }
    }

    // Execute real YAML journey steps when live base URL is available
    for (const yj of executableYamlJourneys) {
      const execRes = await executeYamlJourneySteps(effectiveBaseUrl, yj.steps)
      journeys.push({
        id: yj.id,
        target_nodes: yj.targetNodes,
        status: execRes.passed ? 'passed' : 'failed',
        detail: execRes.detail,
        ...(execRes.steps.length > 0 ? { steps: execRes.steps } : {}),
      })
    }

    // Non-HTML machine & verification endpoint HTTP 200 checks (redirect: 'manual' catches 307/308 redirects)
    if (!selectedRoutes) {
      const machineEndpoints = discoverMachineAndVerificationEndpoints(dir, headGraph)
      if (machineEndpoints.length > 0) {
        const epReport = await checkMachineAndVerificationEndpoints(effectiveBaseUrl, machineEndpoints, fetch, {
          timeoutMs,
        })
        machineEndpointChecks = epReport.checks
        journeys.push({
          id: 'machine-endpoints',
          target_nodes: machineEndpoints.map((ep) => `endpoint:${ep}`),
          status: epReport.passed ? 'passed' : 'failed',
          detail: epReport.passed
            ? `All ${epReport.checks.length} machine/verification endpoint(s) returned HTTP 200 (${machineEndpoints.join(', ')})`
            : epReport.failures.join('; '),
        })
      }
    }

    // Auto-run MCP compliance probe when mcp-server capability is declared (opt-out --skip-mcp-probe)
    if (!selectedRoutes && !skipMcpProbeFlag && declaredCapabilities.has('mcp-server')) {
      const mcpEndpointUrl = new URL('/api/mcp', effectiveBaseUrl).toString()
      mcpProbeReport = await runMcpComplianceProbe(mcpEndpointUrl)
      const failedMcpChecks = mcpProbeReport.checks.filter((c) => !c.passed)
      journeys.push({
        id: 'mcp-compliance',
        target_nodes: ['api:/api/mcp'],
        status: mcpProbeReport.passed ? 'passed' : 'failed',
        detail: mcpProbeReport.passed
          ? `MCP compliance probe passed (${mcpProbeReport.checks.length}/${mcpProbeReport.checks.length} checks, ${mcpProbeReport.tools_count} tool(s))`
          : `MCP compliance probe failed (${failedMcpChecks.map((c) => `${c.id}: ${c.message}`).join('; ')})`,
      })
    }

    if (browserFlag) {
      const resolvedScreenshotsDir = screenshotsDirArg ? resolve(ctx.cwd, screenshotsDirArg) : undefined
      const screenshotDir = screenshotDirArg
        ? resolve(ctx.cwd, screenshotDirArg)
        : resolvedScreenshotsDir ?? resolve(dir, '.aisaas', 'walkthrough')
      const keyPages =
        !selectedRoutes && !allPagesFlag && !sampleDynamicFlag && keyPagesFlag
          ? resolveAppPagesForBrowserAudit(dir, headGraph).filter((p) =>
              p.path === '/' || p.path === '/pricing' || p.path === '/account',
            )
          : undefined
      const autoAuthPages =
        effectiveAuthCookie && !selectedRoutes && !allPagesFlag && !sampleDynamicFlag && !keyPagesFlag
          ? resolveAuthAppGraphPages(dir, headGraph)
              .filter((p) => p === '/account' || p === '/billing')
              .map((path): BrowserAuditPageTarget => ({ path, role: 'auth' }))
          : undefined
      let auditPages: BrowserAuditPageTarget[] | undefined
      if (!selectedRoutes && sampleDynamicFlag) {
        const allAuditPages = resolveAppPagesForBrowserAudit(dir, headGraph)
        sampledDynamicResult = sampleDynamicAuditPages(allAuditPages, {
          dynamicPatterns: classifiedAllPages?.dynamic_paths,
        })
        auditPages = sampledDynamicResult.targets
      } else if (!selectedRoutes && allPagesFlag) {
        auditPages = resolveAppPagesForBrowserAudit(dir, headGraph)
      } else if (keyPages && keyPages.length > 0) {
        auditPages = keyPages
      } else if (autoAuthPages && autoAuthPages.length > 0) {
        auditPages = autoAuthPages
      }
      const browserTargetNodes = selectedRoutes
        ? selectedRoutes.map((r) => `page:${r}`)
        : auditPages
          ? auditPages.map((p) => `page:${p.path}`)
          : ['page:/']
      browserEvidence = await runPlaywrightWalkthrough({
        url: effectiveBaseUrl,
        projectDir: dir,
        screenshotDir,
        ...(resolvedScreenshotsDir ? { screenshotsDir: resolvedScreenshotsDir } : {}),
        viewport,
        mobileCheck: true,
        zeroJsCheck: !skipZeroJsFlag,
        timeoutMs,
        ...(effectiveAuthCookie ? { authCookie: effectiveAuthCookie } : {}),
        ...(selectedRoutes ? { routes: selectedRoutes } : { extraPaths: auditPages }),
        ...(beforeClicks.length > 0 ? { beforeClick: beforeClicks, beforeWaitMs } : {}),
      })
      if (!browserEvidence.available) {
        journeys.push({
          id: 'browser-walkthrough',
          target_nodes: browserTargetNodes,
          status: 'skipped',
          detail: `${browserEvidence.reason}: ${browserEvidence.hint}`,
        })
      } else {
        const shotPaths = Array.from(
          new Set([
            ...browserEvidence.screenshots,
            ...(browserEvidence.pages
              ? browserEvidence.pages.map((p) => p.screenshot_path)
              : [browserEvidence.screenshot_path]),
          ]),
        )
        for (const sp of shotPaths) {
          evidenceRefs.push(`screenshot:${sp}`)
        }
        const auditedCount = browserEvidence.pages ? browserEvidence.pages.length : 1
        journeys.push({
          id: 'browser-walkthrough',
          target_nodes: browserTargetNodes,
          status: browserEvidence.verdict === 'passed' ? 'passed' : 'failed',
          detail:
            browserEvidence.verdict === 'passed'
              ? `Headless Chromium passed (${auditedCount} page(s), CLS=${browserEvidence.cls_score}, screenshot=${browserEvidence.screenshot_path})`
              : `Headless Chromium failed: ${browserEvidence.failures.join('; ')}`,
        })
      }
    }
    const defaultBusinessScriptPath = resolve(dir, 'tests', 'business.mjs')
    const shouldAutoRunBusinessScript = Boolean(
      serveFlag &&
        !journey &&
        !skipBusinessJourneyFlag &&
        !selectedRoutes &&
        existsSync(defaultBusinessScriptPath),
    )
    let businessScriptToRun: string | undefined =
      journey && isBusinessScriptJourney ? journey : undefined

    if (!businessScriptToRun && shouldAutoRunBusinessScript) {
      let scriptSrc = ''
      try {
        scriptSrc = readFileSync(defaultBusinessScriptPath, 'utf8')
      } catch {
        scriptSrc = ''
      }
      const needsPlaywright =
        /(?:from\s+['"]playwright(?:-core)?['"]|require\(\s*['"]playwright(?:-core)?['"]\s*\))/.test(
          scriptSrc,
        )
      if (needsPlaywright) {
        const browserUnavailable = Boolean(browserEvidence && !browserEvidence.available)
        const hasProjectPlaywright = canResolvePlaywrightFromProject(dir)
        const hasChromium = Boolean(
          (browserEvidence?.available && browserEvidence.chromium_path) ||
            detectSystemChromiumPath(),
        )
        if (browserUnavailable || !hasProjectPlaywright || !hasChromium) {
          journeys.push({
            id: 'business',
            target_nodes: [],
            status: 'skipped',
            detail:
              'Auto-run tests/business.mjs skipped (playwright package or Chromium runtime unavailable in project; pass --skip-business-journey to suppress)',
          })
        } else {
          businessScriptToRun = 'tests/business.mjs'
        }
      } else {
        businessScriptToRun = 'tests/business.mjs'
      }
    }

    if (businessScriptToRun) {
      try {
        const steps = await runBusinessJourney(dir, businessScriptToRun, tagged)
        for (const step of steps) {
          journeys.push({
            id: 'business:' + step.id,
            target_nodes: [],
            status: step.passed ? 'passed' : 'failed',
            detail: businessScriptToRun,
          })
        }
      } catch (err) {
        const e = err as {
          code?: number | string | null
          signal?: string | null
          killed?: boolean
          stderr?: string | Buffer
          stdout?: string | Buffer
          message?: string
        }
        const exitCode = typeof e?.code === 'number' ? e.code : null
        const rawStderr =
          typeof e?.stderr === 'string'
            ? e.stderr
            : Buffer.isBuffer(e?.stderr)
              ? e.stderr.toString('utf8')
              : ''
        const rawStdout =
          typeof e?.stdout === 'string'
            ? e.stdout
            : Buffer.isBuffer(e?.stdout)
              ? e.stdout.toString('utf8')
              : ''
        const stderrTail = rawStderr.trim().slice(-600).trim()
        const stdoutTail = rawStdout.trim().slice(-400).trim()

        const snippet = extractJourneyFailureSnippet({
          stderr: rawStderr,
          stdout: rawStdout,
          killed: e?.killed,
          signal: e?.signal,
          message: e?.message,
        })
        const baseDetail =
          'Journey failed or returned invalid step evidence. Inspect the trusted tests/*.mjs script locally.'
        const detail = snippet
          ? `${baseDetail} (${exitCode !== null ? `exit ${exitCode}: ` : ''}${snippet})`
          : exitCode !== null
            ? `${baseDetail} (exit ${exitCode})`
            : baseDetail

        journeys.push({
          id: 'business',
          target_nodes: [],
          status: 'failed',
          detail,
          exit_code: exitCode,
          stderr_tail: stderrTail,
          stdout_tail: stdoutTail,
        })
      }
    }
  }

  let serveBuildInfo: ServeDistFreshnessResult | undefined
  if (urlArg) {
    await runLiveChecks(urlArg)
  } else if (serveFlag) {
    serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
    if (serveBuildInfo.rebuilt_stale_dist && !skipLocalStaticGuard) {
      const freshSeoAudit = auditProjectSeoGeo(dir)
      const freshFailedSeoIds = freshSeoAudit.checks.filter((c) => !c.passed).map((c) => c.id)
      const seoIdx = journeys.findIndex((j) => j.id === 'seo-geo-static-guard')
      if (seoIdx >= 0) {
        journeys[seoIdx] = {
          id: 'seo-geo-static-guard',
          target_nodes: ['page:/'],
          status: freshSeoAudit.passed ? 'passed' : 'failed',
          detail: freshSeoAudit.passed
            ? `All ${freshSeoAudit.total} SEO/GEO static guards passed`
            : `${freshSeoAudit.failed_count} SEO/GEO guard(s) failed (${freshFailedSeoIds.join(', ')})`,
        }
      }
    }
    await withEphemeralLocalServer(
      dir,
      (baseUrl, meta) => runLiveChecks(baseUrl, meta?.authCookie),
      { seedAuthSession: authSessionFlag && !authCookieFlag },
    )
  }

  const required = journeys.filter((j) => j.status !== 'skipped').length
  const passed = journeys.filter((j) => j.status === 'passed').length
  const failed = journeys.filter((j) => j.status === 'failed').length
  const skipped = journeys.filter((j) => j.status === 'skipped').length
  const notices = serveBuildInfo?.warning ? [serveBuildInfo.warning] : []
  const beforeClickActions =
    browserEvidence?.available && browserEvidence.before_click_actions
      ? browserEvidence.before_click_actions
      : undefined
  const beforeClickSummary =
    beforeClickActions !== undefined
      ? (browserEvidence?.available && browserEvidence.before_click_summary
          ? browserEvidence.before_click_summary
          : summarizeBeforeClickActions(beforeClicks, beforeClickActions))
      : undefined
  if (beforeClickActions) {
    for (const action of beforeClickActions) {
      if (!action.clicked) {
        notices.push(
          `before-click selector "${action.selector}" not clicked on ${action.route}: ${action.reason ?? 'element not visible'}`,
        )
      }
    }
  }

  const visualLayoutChecks =
    browserEvidence?.available &&
    Array.isArray(browserEvidence.visual_layout_checks) &&
    browserEvidence.visual_layout_checks.length > 0
      ? withNormalizedCheckStatus(browserEvidence.visual_layout_checks)
      : undefined
  const visualWarnings = visualLayoutChecks ? mergeVisualWarnings(visualLayoutChecks) : undefined
  if (visualWarnings) {
    notices.push(...visualWarnings.notices)
  }

  const structuredFindings =
    browserEvidence?.available && Array.isArray(browserEvidence.findings)
      ? browserEvidence.findings
      : []

  const walkthroughEnv: TargetEnv = ctx.env ?? 'local'
  const walkthroughProjectId = appFlag ?? headGraph.project_id
  const executedAt = new Date().toISOString()
  const commitSha = getGitHeadSha(dir)
  const buildDigest = readWalkthroughBuildDigest(dir, walkthroughEnv)
  const matchedReleaseId = resolveWalkthroughMatchedReleaseId(
    dir,
    walkthroughProjectId,
    walkthroughEnv,
    urlArg,
  )
  const collectedScreenshots = browserEvidence?.available
    ? Array.from(
        new Set(
          [
            ...browserEvidence.screenshots,
            browserEvidence.screenshot_path,
            browserEvidence.mobile_screenshot_path,
            ...(browserEvidence.pages ?? []).flatMap((p) => [
              p.screenshot_path,
              p.mobile_screenshot_path,
            ]),
          ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0),
        ),
      )
    : []
  const screenshotsCount = collectedScreenshots.length
  const missingBrowserEvidence = Boolean(browserFlag && browserEvidence && !browserEvidence.available)
  const browserVerified = Boolean(
    browserFlag &&
      browserEvidence?.available &&
      browserEvidence.verdict === 'passed' &&
      screenshotsCount > 0,
  )
  const verificationScope: VerificationScope = !hasLiveTarget
    ? 'static'
    : walkthroughEnv === 'production' && !serveFlag
      ? 'production_readback'
      : walkthroughEnv === 'sandbox' && !serveFlag
        ? 'sandbox_deployed'
        : browserFlag && browserEvidence?.available
          ? 'local_browser'
          : 'local_miniflare'
  const runtimeVerified = Boolean(
    hasLiveTarget &&
      failed === 0 &&
      required > 0 &&
      (!browserFlag || browserVerified),
  )
  const canSatisfyDecisions: string[] = []
  if (failed === 0 && required > 0) {
    if (verificationScope === 'static') {
      canSatisfyDecisions.push('static_graph_check')
    } else if (verificationScope === 'local_miniflare') {
      canSatisfyDecisions.push('local_http_smoke')
    } else if (verificationScope === 'local_browser') {
      canSatisfyDecisions.push('local_http_smoke', 'local_browser_walkthrough')
    } else if (verificationScope === 'sandbox_deployed') {
      canSatisfyDecisions.push('sandbox_http_smoke')
      if (browserVerified) {
        canSatisfyDecisions.push('sandbox_browser_walkthrough', 'sandbox_responsive_automated')
      }
      if (mcpProbeReport?.passed) {
        canSatisfyDecisions.push('sandbox_distribution_mcp')
      }
    } else if (verificationScope === 'production_readback') {
      canSatisfyDecisions.push('production_readback')
    }
  }
  const graduationMissingRequirements: string[] = []
  if (!hasLiveTarget) graduationMissingRequirements.push('live_target_required')
  if (walkthroughEnv !== 'sandbox' || serveFlag) {
    graduationMissingRequirements.push('sandbox_deployed_env_required')
  }
  if (!browserVerified) graduationMissingRequirements.push('browser_screenshots_required')
  const walkthroughEvidence = {
    project_id: walkthroughProjectId,
    env: walkthroughEnv,
    release_id: matchedReleaseId,
    commit_sha: commitSha,
    build_digest: buildDigest,
    executed_at: executedAt,
    verification_scope: verificationScope,
    runtime_verified: runtimeVerified,
    browser_verified: browserVerified,
    screenshots_count: screenshotsCount,
    can_satisfy_decisions: canSatisfyDecisions,
  }
  const decisionScope = {
    verification_scope: verificationScope,
    runtime_verified: runtimeVerified,
    browser_verified: browserVerified,
    screenshots_count: screenshotsCount,
    graduation_eligible:
      verificationScope === 'sandbox_deployed' &&
      runtimeVerified &&
      browserVerified &&
      screenshotsCount > 0 &&
      Boolean(matchedReleaseId),
    can_satisfy_decisions: canSatisfyDecisions,
    missing_for_graduation: graduationMissingRequirements,
    human_visual_review_required: true,
  }

  const artifactUpload: WalkthroughArtifactUploadReceipt = {
    enabled: getBooleanFlag(ctx.flags, 'upload-artifacts'),
    authorized: false,
    destination_env: null,
    destination_url: null,
    allowed_kinds: ['walkthrough_screenshot', 'raw_log'],
    max_screenshots: 8,
    max_artifact_bytes: MAX_ARTIFACT_BYTES,
    redaction_policy: 'strip_secrets_tokens_cookies_pii',
    redactions_count: 0,
    attempted: 0,
    succeeded: 0,
    failed: 0,
    total_bytes_attempted: 0,
    total_bytes_uploaded: 0,
    skipped_reason: null,
    failures: [],
  }

  const payload = {
    dir,
    project_id: walkthroughProjectId,
    env: walkthroughEnv,
    release_id: matchedReleaseId,
    commit_sha: commitSha,
    build_digest: buildDigest,
    executed_at: executedAt,
    verification_scope: verificationScope,
    runtime_verified: runtimeVerified,
    browser_verified: browserVerified,
    screenshots_count: screenshotsCount,
    evidence: walkthroughEvidence,
    decision_scope: decisionScope,
    targeted: Boolean(affectedBy),
    affected_node_ids: affectedNodeIds,
    ...(selectedRoutes ? { selected_routes: selectedRoutes } : {}),
    required,
    passed,
    failed,
    skipped,
    finding_ids: structuredFindings.map((f) => `${f.code}:${f.path}`),
    ...(structuredFindings.length > 0 ? { findings: structuredFindings } : {}),
    evidence_refs: evidenceRefs,
    r2_artifact_refs: [] as string[],
    remote_applied: false,
    artifact_upload: artifactUpload,
    journeys,
    ...(browserEvidence ? { browser_evidence: browserEvidence } : {}),
    ...(visualLayoutChecks ? { visual_layout_checks: visualLayoutChecks, checks: visualLayoutChecks } : {}),
    ...(visualWarnings && visualWarnings.summary.length > 0
      ? { warning_summary: visualWarnings.summary }
      : {}),
    ...(machineEndpointChecks ? { machine_endpoint_checks: machineEndpointChecks } : {}),
    ...(mcpProbeReport ? { mcp_probe: mcpProbeReport } : {}),
    ...(effectiveAuthCookieUsed ? { authenticated: true } : {}),
    ...(beforeClickActions ? { before_click_actions: beforeClickActions } : {}),
    ...(beforeClickSummary ? { before_click_summary: beforeClickSummary } : {}),
    ...(classifiedAllPages
      ? {
          skipped_non_html_paths: classifiedAllPages.non_html_paths,
          ...(classifiedAllPages.dynamic_paths.length > 0
            ? { skipped_dynamic_paths: classifiedAllPages.dynamic_paths }
            : {}),
        }
      : {}),
    ...(sampledDynamicResult
      ? {
          sampled_dynamic: true,
          sampled_dynamic_patterns: sampledDynamicResult.groups,
          omitted_dynamic_sample_paths: sampledDynamicResult.omitted_paths,
        }
      : {}),
    ...(serveBuildInfo?.stale_dist_detected
      ? {
          stale_dist_detected: true,
          rebuilt_stale_dist: serveBuildInfo.rebuilt_stale_dist,
          stale_files_sample: serveBuildInfo.stale_files_sample,
          ...(serveBuildInfo.warning ? { stale_dist_warning: serveBuildInfo.warning } : {}),
        }
      : {}),
  }

  // P0-02: Strict destination-isolated, opt-in R2 artifact upload.
  // Local walkthroughs NEVER implicitly POST logs or screenshots to any Console.
  const explicitConsoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ||
    process.env.AISAAS_CONSOLE_ENV?.trim() ||
    undefined
  const explicitConsoleEnv: 'sandbox' | 'production' | undefined =
    explicitConsoleEnvRaw === 'sandbox' || explicitConsoleEnvRaw === 'production'
      ? explicitConsoleEnvRaw
      : undefined

  if (!artifactUpload.enabled) {
    artifactUpload.skipped_reason =
      walkthroughEnv === 'local' ? 'local_default_no_remote_upload' : 'upload_not_requested'
  } else if (walkthroughEnv === 'local') {
    artifactUpload.skipped_reason = explicitConsoleEnv
      ? 'env_destination_mismatch'
      : 'local_env_no_remote_destination'
    notices.push(
      'Walkthrough artifact upload skipped: --env local does not upload to any remote Console. Re-run against a deployed sandbox with --env sandbox --upload-artifacts to sync sandbox artifacts.',
    )
  } else if (explicitConsoleEnv && explicitConsoleEnv !== walkthroughEnv) {
    artifactUpload.skipped_reason = 'env_destination_mismatch'
    notices.push(
      `Walkthrough artifact upload blocked: --env ${walkthroughEnv} does not match --console-env ${explicitConsoleEnv}.`,
    )
  } else {
    const controlCreds = resolveWalkthroughControlCredentials(walkthroughEnv, explicitConsoleEnv)
    if (!controlCreds.dashboardUrl || !controlCreds.token) {
      artifactUpload.skipped_reason = 'missing_matched_credentials'
    } else {
      artifactUpload.authorized = true
      artifactUpload.destination_env = walkthroughEnv
      try {
        artifactUpload.destination_url = new URL(controlCreds.dashboardUrl).origin
      } catch {
        artifactUpload.destination_url = controlCreds.dashboardUrl
      }

      const priorityScreenshots = selectPriorityWalkthroughScreenshots(
        browserEvidence,
        artifactUpload.max_screenshots,
      )
      const shouldUpload = priorityScreenshots.length > 0 || journeys.length > 0
      if (!shouldUpload) {
        artifactUpload.skipped_reason = 'no_artifacts_to_upload'
      } else {
        const redactionCounter = { count: 0 }
        const summaryDoc = redactWalkthroughArtifactValue(
          {
            project_id: walkthroughProjectId,
            env: walkthroughEnv,
            release_id: matchedReleaseId,
            commit_sha: commitSha,
            build_digest: buildDigest,
            verification_scope: verificationScope,
            runtime_verified: runtimeVerified,
            browser_verified: browserVerified,
            screenshots_count: screenshotsCount,
            targeted: payload.targeted,
            affected_node_ids: payload.affected_node_ids,
            ...(selectedRoutes ? { selected_routes: selectedRoutes } : {}),
            required: payload.required,
            passed: payload.passed,
            failed: payload.failed,
            skipped: payload.skipped,
            journeys: payload.journeys,
            evidence_refs: [...evidenceRefs],
            ...(browserEvidence ? { browser_evidence: browserEvidence } : {}),
            ...(visualLayoutChecks ? { visual_layout_checks: visualLayoutChecks } : {}),
            ...(beforeClickSummary ? { before_click_summary: beforeClickSummary } : {}),
            created_at: executedAt,
          },
          redactionCounter,
        )
        artifactUpload.redactions_count = redactionCounter.count

        const summaryFilename = `walkthrough-summary-${Date.now()}.json`
        const summaryContent = JSON.stringify(summaryDoc, null, 2)
        const summaryBytes = Buffer.byteLength(summaryContent, 'utf8')

        type UploadDescriptor = {
          kind: 'walkthrough_screenshot' | 'raw_log'
          filename: string
          bytes: number
          run: () => ReturnType<typeof uploadArtifactToDashboard>
        }

        const uploadDescriptors: UploadDescriptor[] = priorityScreenshots.map((filePath) => {
          let bytes = 0
          try {
            bytes = statSync(filePath).size
          } catch {
            bytes = 0
          }
          return {
            kind: 'walkthrough_screenshot',
            filename: filePath.split(/[\\/]/).pop() || filePath,
            bytes,
            run: () =>
              uploadLocalFileArtifact({
                filePath,
                dashboardUrl: controlCreds.dashboardUrl,
                token: controlCreds.token,
                projectId: walkthroughProjectId,
                env: walkthroughEnv,
                kind: 'walkthrough_screenshot',
                maxBytes: artifactUpload.max_artifact_bytes,
              }),
          }
        })

        uploadDescriptors.push({
          kind: 'raw_log',
          filename: summaryFilename,
          bytes: summaryBytes,
          run: () =>
            uploadArtifactToDashboard({
              dashboardUrl: controlCreds.dashboardUrl,
              token: controlCreds.token,
              projectId: walkthroughProjectId,
              env: walkthroughEnv,
              kind: 'raw_log',
              filename: summaryFilename,
              contentType: 'application/json',
              content: summaryContent,
              maxBytes: artifactUpload.max_artifact_bytes,
            }),
        })

        artifactUpload.attempted = uploadDescriptors.length
        artifactUpload.total_bytes_attempted = uploadDescriptors.reduce(
          (sum, d) => sum + d.bytes,
          0,
        )

        const uploadResults = await Promise.all(
          uploadDescriptors.map(async (desc) => ({ desc, res: await desc.run() })),
        )
        for (const { desc, res: uploadRes } of uploadResults) {
          if (uploadRes.ok) {
            artifactUpload.succeeded += 1
            artifactUpload.total_bytes_uploaded += uploadRes.size || desc.bytes
            if (!payload.r2_artifact_refs.includes(uploadRes.ref)) {
              payload.r2_artifact_refs.push(uploadRes.ref)
            }
            if (!evidenceRefs.includes(uploadRes.ref)) {
              evidenceRefs.push(uploadRes.ref)
            }
          } else {
            artifactUpload.failed += 1
            artifactUpload.failures.push({
              kind: desc.kind,
              filename: desc.filename,
              reason: uploadRes.reason,
            })
          }
        }
        payload.remote_applied = artifactUpload.succeeded > 0
      }
    }
  }

  const executionReceipt = {
    mode: 'apply' as const,
    remote_applied: payload.remote_applied,
  }

  if (failed || (journey && missingBrowserEvidence)) {
    const auditedPages =
      browserEvidence && browserEvidence.available && Array.isArray(browserEvidence.pages)
        ? browserEvidence.pages
        : []
    const failingPaths = Array.from(
      new Set([
        ...auditedPages
          .filter((p) => p.verdict === 'failed' || p.failures.length > 0)
          .map((p) => p.path),
        ...structuredFindings.map((f) => f.path).filter(Boolean),
      ]),
    )
    const targetFlag = serveFlag
      ? '--serve'
      : urlArg
        ? `--url ${urlArg}`
        : ''
    const rerunCommand =
      failingPaths.length > 0
        ? [
            'aisaaskit project qa walkthrough',
            `--dir ${dir}`,
            targetFlag,
            browserFlag ? '--browser' : '',
            `--paths ${failingPaths.join(',')}`,
            '--json',
          ]
            .filter(Boolean)
            .join(' ')
        : undefined
    const failedPayload = rerunCommand ? { ...payload, rerun_command: rerunCommand } : payload
    const failureReason = formatWalkthroughFailureReason({
      journeys,
      missingBrowserEvidence,
      browserEvidence,
    })
    const failRes = gateFailedResult(
      QA_WALKTHROUGH_SPEC.id,
      failedPayload,
      failureReason,
      'WALKTHROUGH_FAILED',
      rerunCommand ? `Fast targeted re-check: ${rerunCommand}` : undefined,
      { notices },
    )
    failRes.envelope.execution = executionReceipt
    persistProjectEvidenceReceipt({
      dir,
      fileName: `walkthrough-${walkthroughEnv}.json`,
      dryRun: ctx.dryRun,
      receipt: {
        ...failRes.envelope,
        can_proceed: false,
        project_id: walkthroughProjectId,
        env: walkthroughEnv,
        release_id: matchedReleaseId,
        commit_sha: commitSha,
        build_digest: buildDigest,
        executed_at: executedAt,
        verification_scope: verificationScope,
        runtime_verified: runtimeVerified,
        browser_verified: browserVerified,
        screenshots_count: screenshotsCount,
      },
    })
    return failRes
  }

  const staticOnlyInconclusive = !hasLiveTarget
  const browserWithoutScreenshots = Boolean(
    browserFlag && !missingBrowserEvidence && screenshotsCount === 0,
  )
  if (staticOnlyInconclusive) {
    notices.push(
      'Static-only walkthrough (verification_scope=static, runtime_verified=false, 0 screenshots): AppGraph node checks passed but live runtime and visual verification were not executed. Run with --serve --browser (local) or --env sandbox --browser (sandbox) before graduation.',
    )
  } else if (browserWithoutScreenshots) {
    notices.push(
      'Browser walkthrough produced 0 screenshots (browser_verified=false); marking verdict inconclusive.',
    )
  }

  const isInconclusive =
    required === 0 ||
    missingBrowserEvidence ||
    staticOnlyInconclusive ||
    browserWithoutScreenshots

  const okRes = okResult(QA_WALKTHROUGH_SPEC.id, payload, {
    verdict: isInconclusive ? 'inconclusive' : 'passed',
    notices,
  })
  okRes.envelope.execution = executionReceipt
  persistProjectEvidenceReceipt({
    dir,
    fileName: `walkthrough-${walkthroughEnv}.json`,
    dryRun: ctx.dryRun,
    receipt: {
      ...okRes.envelope,
      can_proceed: !isInconclusive && runtimeVerified,
      project_id: walkthroughProjectId,
      env: walkthroughEnv,
      release_id: matchedReleaseId,
      commit_sha: commitSha,
      build_digest: buildDigest,
      executed_at: executedAt,
      verification_scope: verificationScope,
      runtime_verified: runtimeVerified,
      browser_verified: browserVerified,
      screenshots_count: screenshotsCount,
    },
  })
  return okRes
}
