import { resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import {
  CliExecutionError,
  gateFailedResult,
  okResult,
  type CommandResult,
} from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { getLinkedApp } from '../../../core/app-links.js'
import type { PricingParityFinding, PricingParityReport } from './types.js'
import { QA_PRICING_PARITY_SPEC } from './specs.js'
import { resolveSmokeTargetUrl } from './shared.js'
import { ensureFreshDistForServe, withEphemeralLocalServer } from './server.js'

function stripHtmlForParity(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/\s+/g, ' ')
    .trim()
}

export function analyzePricingParity(
  origin: string,
  pages: Array<{ path: string; url: string; status_code: number; html: string }>,
): PricingParityReport {
  const findings: PricingParityFinding[] = []
  const pagesChecked = pages.map((p) => ({
    path: p.path,
    url: p.url,
    status_code: p.status_code,
    ok: p.status_code >= 200 && p.status_code < 400,
  }))

  const pricingPage = pages.find((p) => p.path === '/pricing' && p.status_code >= 200 && p.status_code < 400)
  const devPage = pages.find((p) => p.path === '/developers' && p.status_code >= 200 && p.status_code < 400)

  if (pricingPage && devPage) {
    const devText = stripHtmlForParity(devPage.html)
    const devOffersFreeApiKey =
      /free\s+(?:signed-in\s+)?(?:api\s*key|mcp\s*key|account.*api\s*key|google\s+sign-in.*api\s*key)/i.test(devText) ||
      /15\s*(?:extractions)?\/day.*free\s*(?:api|sign-in)/i.test(devText)
    if (devOffersFreeApiKey) {
      const apiRowMatch = /<tr[^>]*>[\s\S]*?(?:REST\s+API|MCP\s+Server)[\s\S]*?<\/tr>/i.exec(pricingPage.html)
      if (apiRowMatch) {
        const firstTd = /<td[^>]*>([\s\S]*?)<\/td>/i.exec(apiRowMatch[0])
        const freeCell = firstTd ? stripHtmlForParity(firstTd[1]) : ''
        if (/^(?:[-–—]|no|none|not included|paid only)$/i.test(freeCell)) {
          findings.push({
            id: 'parity.free_api_key_mismatch',
            severity: 'error',
            message: `/developers offers a free API/MCP key, but /pricing Free column still shows "${freeCell || '(empty)'}" for REST API / MCP.`,
            evidence: {
              pricing_free_cell: freeCell,
              developers_path: devPage.path,
              pricing_path: pricingPage.path,
            },
          })
        }
      }
    }
  }

  const litePrices = new Map<string, Set<string>>()
  const proPrices = new Map<string, Set<string>>()
  for (const p of pages) {
    if (p.status_code < 200 || p.status_code >= 400) continue
    const text = stripHtmlForParity(p.html)
    for (const m of text.matchAll(/Transcript\s+Lite[^$]{0,30}\$(\d+(?:\.\d{2})?)\s*\/\s*(?:mo|month)\b/gi)) {
      const price = m[1]
      if (Number(price) <= 0) continue
      if (!litePrices.has(price)) litePrices.set(price, new Set())
      litePrices.get(price)!.add(p.path)
    }
    for (const m of text.matchAll(/\bPro\b[^$]{0,20}\$(\d+(?:\.\d{2})?)\s*\/\s*(?:mo|month)\b/gi)) {
      const price = m[1]
      if (Number(price) <= 0) continue
      if (!proPrices.has(price)) proPrices.set(price, new Set())
      proPrices.get(price)!.add(p.path)
    }
  }
  if (litePrices.size > 1) {
    findings.push({
      id: 'parity.lite_price_drift',
      severity: 'error',
      message: `Conflicting Transcript Lite prices found across pages: ${[...litePrices.keys()].map((k) => `$${k}`).join(' vs ')}.`,
      evidence: Object.fromEntries([...litePrices.entries()].map(([k, v]) => [`$${k}`, [...v]])),
    })
  }
  if (proPrices.size > 1) {
    findings.push({
      id: 'parity.pro_price_drift',
      severity: 'error',
      message: `Conflicting Pro prices found across pages: ${[...proPrices.keys()].map((k) => `$${k}`).join(' vs ')}.`,
      evidence: Object.fromEntries([...proPrices.entries()].map(([k, v]) => [`$${k}`, [...v]])),
    })
  }

  const reachableCount = pagesChecked.filter((p) => p.ok).length
  if (pagesChecked.length === 0 || reachableCount === 0) {
    findings.push({
      id: 'parity.no_reachable_pages',
      severity: 'error',
      message: `No pricing-parity pages were reachable at ${origin} (0/${pagesChecked.length} returned HTTP 2xx/3xx).`,
      evidence: {
        origin,
        pages_checked: pagesChecked.map((p) => ({ path: p.path, status_code: p.status_code })),
      },
    })
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length
  return {
    origin,
    pages_checked: pagesChecked,
    findings,
    passed: errorCount === 0,
    summary:
      reachableCount === 0
        ? `Pricing parity failed: 0/${pagesChecked.length} page(s) reachable at ${origin}.`
        : errorCount === 0
          ? `Pricing parity passed across ${reachableCount}/${pagesChecked.length} page(s).`
          : `Pricing parity failed (${errorCount} contradiction(s) across ${reachableCount}/${pagesChecked.length} reachable page(s)).`,
  }
}

export async function handleQaPricingParity(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const serveFlag = getBooleanFlag(ctx.flags, 'serve')
  const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
  let rawOrigin = getStringFlag(ctx.flags, 'url')?.trim()
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  const rawEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
  const targetEnv: TargetEnv | undefined =
    rawEnv === 'sandbox' || rawEnv === 'production' || rawEnv === 'local'
      ? rawEnv
      : undefined

  if (!rawOrigin && !serveFlag && targetEnv) {
    const auto = resolveSmokeTargetUrl(dir, targetEnv, appId)
    if (auto) {
      rawOrigin = auto.url
    }
  }
  if (!rawOrigin && !serveFlag && (!targetEnv || targetEnv === 'production')) {
    const linkedDomain = appId ? getLinkedApp(appId)?.domain : undefined
    if (linkedDomain && linkedDomain.trim()) {
      const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      rawOrigin = `https://${cleanHost}`
    } else {
      const autoProd = resolveSmokeTargetUrl(dir, 'production', appId)
      if (autoProd) {
        rawOrigin = autoProd.url
      }
    }
  }
  if (!rawOrigin && !serveFlag) {
    throw new CliExecutionError({
      code: 'MISSING_ORIGIN',
      category: 'args',
      reason:
        targetEnv === 'sandbox'
          ? 'project qa pricing-parity --env sandbox could not resolve a sandbox URL from releases.json or wrangler.jsonc.'
          : 'project qa pricing-parity requires --url <origin>, --serve, --env sandbox with a project dir, or --project <id> with a linked domain.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint:
        targetEnv === 'sandbox'
          ? 'Pass --url <sandbox-url> or --serve --dir <project-dir>.'
          : 'Example: aisaaskit project qa pricing-parity --dir . --env sandbox --json (or --serve)',
    })
  }

  const rawPages = getStringFlag(ctx.flags, 'pages')?.trim() || '/pricing,/developers,/extension'
  const paths = rawPages
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith('/') ? p : `/${p}`))

  const runPricingParityForOrigin = async (originInput: string): Promise<PricingParityReport> => {
    const origin = originInput.replace(/\/+$/, '')
    const fetched = await Promise.all(
      paths.map(async (p) => {
        const taggedUrl = new URL(p, `${origin}/`)
        if (!taggedUrl.searchParams.has('utm_source')) {
          taggedUrl.searchParams.set('utm_source', 'qa')
        }
        const url = taggedUrl.toString()
        try {
          const res = await fetch(url, {
            headers: {
              'X-AISaaS-QA': '1',
              'User-Agent': 'aisaaskit-qa-pricing-parity/1.0',
            },
            signal: AbortSignal.timeout(15_000),
          })
          const html = await res.text()
          return { path: p, url, status_code: res.status, html }
        } catch {
          return { path: p, url, status_code: 0, html: '' }
        }
      }),
    )
    return analyzePricingParity(origin, fetched)
  }

  let report: PricingParityReport
  let notices: string[] = []
  if (serveFlag && !rawOrigin) {
    const serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
    if (serveBuildInfo?.warning) {
      notices = [serveBuildInfo.warning]
    }
    report = await withEphemeralLocalServer(dir, (baseUrl) =>
      runPricingParityForOrigin(baseUrl),
    )
  } else {
    report = await runPricingParityForOrigin(rawOrigin!)
  }

  if (!report.passed) {
    return gateFailedResult(
      QA_PRICING_PARITY_SPEC.id,
      report,
      report.summary,
      'QA_PRICING_PARITY_FAILED',
    )
  }
  return okResult(QA_PRICING_PARITY_SPEC.id, report, {
    verdict: 'passed',
    ...(notices.length > 0 ? { notices } : {}),
  })
}
