import { existsSync } from 'node:fs'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import {
  CliExecutionError,
  gateFailedResult,
  okResult,
  withNormalizedCheckStatus,
  type CommandResult,
} from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { getLinkedApp } from '../../../core/app-links.js'
import type { McpComplianceCheck, McpComplianceReport } from './types.js'
import { QA_MCP_SPEC } from './specs.js'
import { inferSmokeTargetEnvFromUrl, resolveQaProjectDir } from './shared.js'
import {
  persistProjectEvidenceReceipt,
  resolveProjectReceiptMetadata,
  type EvidenceVerificationScope,
} from '../evidence-receipt.js'

const CANONICAL_MCP_REGISTRY_SLUG_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9._-]+$/i

function hostToReverseDnsNamespace(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '')
  return clean.split('.').filter(Boolean).reverse().join('.')
}

function matchesReverseDnsHost(slug: string, hostname: string): boolean {
  const slashIdx = slug.indexOf('/')
  if (slashIdx <= 0) return false
  const ns = slug.slice(0, slashIdx).toLowerCase()
  const fullRev = hostToReverseDnsNamespace(hostname)
  if (!fullRev) return false
  if (ns === fullRev) return true
  const labels = hostname.trim().toLowerCase().replace(/^www\./, '').split('.').filter(Boolean)
  if (labels.length > 2) {
    const apexRev = labels.slice(-2).reverse().join('.')
    if (ns === apexRev) return true
  }
  return false
}

export async function runMcpComplianceProbe(
  endpointUrl: string,
  opts: {
    tool?: string
    skipAuthProbe?: boolean
    registrySlug?: string
    fetchImpl?: typeof fetch
    timeoutMs?: number
  } = {},
): Promise<McpComplianceReport> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 12_000
  const startedAt = Date.now()
  const checks: McpComplianceCheck[] = []
  let protocolVersion: string | null = null
  let serverName: string | null = null
  let tools: string[] = []

  const postRpc = async (body: Record<string, unknown>) => {
    const res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'X-AISaaS-QA': '1',
        'User-Agent': 'AISaaS-QA-MCP/1.0',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json: Record<string, unknown> | null = null
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null
    } catch {
      json = null
    }
    return { status: res.status, text, json }
  }

  // 1. initialize
  try {
    const r = await postRpc({
      jsonrpc: '2.0',
      id: 'qa-init',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'aisaaskit-qa', version: '1.0.0' } },
    })
    const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
    protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : null
    const info = (result?.serverInfo && typeof result.serverInfo === 'object' ? result.serverInfo : null) as Record<string, unknown> | null
    serverName = typeof info?.name === 'string' ? info.name : null
    const ok = r.status === 200 && Boolean(protocolVersion && serverName) && !r.json?.error
    checks.push({
      id: 'mcp.initialize',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `initialize OK (${serverName}, protocol ${protocolVersion}).`
        : `initialize failed (HTTP ${r.status}${r.json?.error ? `, error=${JSON.stringify(r.json.error)}` : ''}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.initialize',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `initialize network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 2. notifications/initialized (without id)
  try {
    const r = await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const ok = [200, 202, 204].includes(r.status) && !r.json?.error
    checks.push({
      id: 'mcp.notification_no_id',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `notifications/initialized (no id) accepted (HTTP ${r.status}).`
        : `notifications/initialized (no id) rejected (HTTP ${r.status}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.notification_no_id',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `notifications/initialized (no id) network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 3. notifications/initialized (with id - non-strict discovery clients)
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-notif', method: 'notifications/initialized' })
    const ok = [200, 202, 204].includes(r.status) && !r.json?.error
    checks.push({
      id: 'mcp.notification_with_id',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `notifications/initialized (with id) accepted cleanly (HTTP ${r.status}).`
        : `notifications/initialized (with id) returned error (HTTP ${r.status}, ${JSON.stringify(r.json?.error ?? r.text.slice(0, 120))}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.notification_with_id',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `notifications/initialized (with id) network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 4. tools/list
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-tools', method: 'tools/list' })
    const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
    const rawTools = Array.isArray(result?.tools) ? (result!.tools as Array<Record<string, unknown>>) : null
    tools = rawTools ? rawTools.map((t) => String(t.name ?? '')).filter(Boolean) : []
    const ok = r.status === 200 && Array.isArray(rawTools) && !r.json?.error
    checks.push({
      id: 'mcp.tools_list',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok
        ? `tools/list returned ${tools.length} tool(s).`
        : `tools/list failed (HTTP ${r.status}).`,
      details: { tools },
    })
  } catch (err) {
    checks.push({
      id: 'mcp.tools_list',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `tools/list network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 5. prompts/list, resources/list, resources/templates/list
  const listFailures: string[] = []
  let listLastStatus = 200
  for (const [method, key] of [
    ['prompts/list', 'prompts'],
    ['resources/list', 'resources'],
    ['resources/templates/list', 'resourceTemplates'],
  ] as const) {
    try {
      const r = await postRpc({ jsonrpc: '2.0', id: `qa-${method}`, method })
      listLastStatus = r.status
      const result = (r.json?.result && typeof r.json.result === 'object' ? r.json.result : null) as Record<string, unknown> | null
      if (r.status !== 200 || r.json?.error || !Array.isArray(result?.[key])) {
        listFailures.push(`${method} (HTTP ${r.status}${r.json?.error ? ' ' + JSON.stringify(r.json.error) : ''})`)
      }
    } catch (err) {
      listFailures.push(`${method} (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  checks.push({
    id: 'mcp.empty_lists',
    passed: listFailures.length === 0,
    severity: 'error',
    status_code: listLastStatus,
    message:
      listFailures.length === 0
        ? 'prompts/list, resources/list, and resources/templates/list all returned valid JSON-RPC lists.'
        : `List method failure(s): ${listFailures.join('; ')}`,
    ...(listFailures.length > 0 ? { details: { failures: listFailures } } : {}),
  })

  // 6. ping
  try {
    const r = await postRpc({ jsonrpc: '2.0', id: 'qa-ping', method: 'ping' })
    const ok = r.status === 200 && !r.json?.error
    checks.push({
      id: 'mcp.ping',
      passed: ok,
      severity: 'error',
      status_code: r.status,
      message: ok ? 'ping OK (HTTP 200).' : `ping failed (HTTP ${r.status}).`,
    })
  } catch (err) {
    checks.push({
      id: 'mcp.ping',
      passed: false,
      severity: 'error',
      status_code: 0,
      message: `ping network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // 7. Unauthenticated tools/call safety probe
  const probeTool = opts.tool?.trim() || tools[0]
  if (!opts.skipAuthProbe && probeTool) {
    try {
      const r = await postRpc({
        jsonrpc: '2.0',
        id: 'qa-auth-probe',
        method: 'tools/call',
        params: { name: probeTool, arguments: {} },
      })
      const ok = r.status < 500 && Boolean(r.json && (r.json.result !== undefined || r.json.error !== undefined))
      const hasGuideUrl = /https?:\/\/[^\s"\\]+/i.test(r.text)
      checks.push({
        id: 'mcp.unauth_tool_call',
        passed: ok,
        severity: 'error',
        status_code: r.status,
        message: ok
          ? `Unauthenticated tools/call (${probeTool}) handled safely (HTTP ${r.status}${hasGuideUrl ? ', actionable setup URL present' : ''}).`
          : `Unauthenticated tools/call (${probeTool}) crashed or returned non-JSON-RPC (HTTP ${r.status}).`,
        details: { tool: probeTool, auth_guide_url_detected: hasGuideUrl },
      })
    } catch (err) {
      checks.push({
        id: 'mcp.unauth_tool_call',
        passed: false,
        severity: 'error',
        status_code: 0,
        message: `Unauthenticated tools/call network error: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  // 8. Canonical Official MCP Registry slug alignment & Glama/mcptry well-known checks
  let parsedEndpoint: URL | null = null
  try {
    parsedEndpoint = new URL(endpointUrl)
  } catch {
    parsedEndpoint = null
  }

  let resolvedRegistrySlug: string | null = opts.registrySlug?.trim() || null
  if (parsedEndpoint) {
    const origin = parsedEndpoint.origin
    const mcpPath = parsedEndpoint.pathname.replace(/\/+$/, '')
    const getWellKnown = async (path: string) => {
      try {
        const res = await fetchImpl(`${origin}${path}`, {
          method: 'GET',
          headers: {
            accept: 'application/json, text/plain',
            'X-AISaaS-QA': '1',
            'User-Agent': 'AISaaS-QA-MCP/1.0',
          },
          signal: AbortSignal.timeout(Math.min(timeoutMs, 6_000)),
        })
        const text = await res.text()
        let json: Record<string, unknown> | null = null
        try {
          const parsed = text ? JSON.parse(text) : null
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>
          }
        } catch {
          json = null
        }
        // Ignore JSON-RPC mock handlers that respond to GET with JSON-RPC envelopes
        if (json && 'jsonrpc' in json) {
          return { status: 404, text: '', json: null }
        }
        return { status: res.status, text, json }
      } catch {
        return { status: 0, text: '', json: null }
      }
    }

    const cardRes = await getWellKnown('/.well-known/mcp/server-card.json')
    const cardName =
      cardRes.status === 200 && cardRes.json
        ? (typeof cardRes.json.registryName === 'string' && cardRes.json.registryName.trim()) ||
          (typeof cardRes.json.name === 'string' && cardRes.json.name.trim()) ||
          (cardRes.json.serverInfo &&
          typeof cardRes.json.serverInfo === 'object' &&
          typeof (cardRes.json.serverInfo as Record<string, unknown>).name === 'string'
            ? String((cardRes.json.serverInfo as Record<string, unknown>).name).trim()
            : null)
        : null

    const observedReverseDns =
      (cardName && cardName.includes('/') ? cardName : null) ||
      (serverName && serverName.includes('/') ? serverName : null)
    if (!resolvedRegistrySlug && observedReverseDns) {
      resolvedRegistrySlug = observedReverseDns
    }

    const isLoopbackOrPreviewHost = (hostname: string): boolean => {
      const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
      if (!h) return true
      if (
        h === 'localhost' ||
        h === '0.0.0.0' ||
        h === '::1' ||
        h === '::' ||
        h === '0:0:0:0:0:0:0:1' ||
        h === '0:0:0:0:0:0:0:0' ||
        /^(?:0{1,4}:){7}0{0,3}[01]$/.test(h) ||
        h.endsWith('.localhost')
      ) {
        return true
      }
      if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true
      if (h.endsWith('.workers.dev') || h.endsWith('.pages.dev')) return true
      return false
    }

    const rawCardWebsiteUrl =
      cardRes.status === 200 && cardRes.json
        ? (typeof cardRes.json.websiteUrl === 'string' && cardRes.json.websiteUrl.trim()) ||
          (typeof cardRes.json.website_url === 'string' && cardRes.json.website_url.trim()) ||
          null
        : null
    let cardWebsiteHost: string | null = null
    if (rawCardWebsiteUrl) {
      try {
        const parsedWebsite = new URL(rawCardWebsiteUrl)
        if (parsedWebsite.protocol === 'http:' || parsedWebsite.protocol === 'https:') {
          cardWebsiteHost = parsedWebsite.hostname || null
        } else {
          checks.push({
            id: 'mcp.server_card_website_url',
            passed: false,
            severity: 'error',
            status_code: cardRes.status || 200,
            message: `Server card websiteUrl "${rawCardWebsiteUrl}" uses disallowed protocol "${parsedWebsite.protocol}" (only http: and https: are allowed).`,
            details: {
              website_url: rawCardWebsiteUrl,
              protocol: parsedWebsite.protocol,
            },
          })
        }
      } catch {
        cardWebsiteHost = null
      }
    }

    const endpointIsPreviewOrLoopback = isLoopbackOrPreviewHost(parsedEndpoint.hostname)
    const alignmentHost =
      endpointIsPreviewOrLoopback && cardWebsiteHost && !isLoopbackOrPreviewHost(cardWebsiteHost)
        ? cardWebsiteHost
        : parsedEndpoint.hostname
    const skipHostAlignment =
      endpointIsPreviewOrLoopback && isLoopbackOrPreviewHost(alignmentHost)

    const expectedReversePrefix = hostToReverseDnsNamespace(alignmentHost)
    if (opts.registrySlug?.trim()) {
      const expectedSlug = opts.registrySlug.trim()
      const validFormat = CANONICAL_MCP_REGISTRY_SLUG_RE.test(expectedSlug)
      const domainAligned =
        skipHostAlignment || (validFormat && matchesReverseDnsHost(expectedSlug, alignmentHost))
      const cardAligned =
        !cardName ||
        !cardName.includes('/') ||
        cardName.toLowerCase() === expectedSlug.toLowerCase()
      const serverAligned =
        !serverName ||
        !serverName.includes('/') ||
        serverName.toLowerCase() === expectedSlug.toLowerCase()
      const ok = validFormat && domainAligned && cardAligned && serverAligned
      checks.push({
        id: 'mcp.registry_slug_alignment',
        passed: ok,
        severity: 'error',
        status_code: cardRes.status || 200,
        message: ok
          ? skipHostAlignment
            ? `Canonical MCP Registry slug "${expectedSlug}" format valid (host alignment skipped for preview/loopback host ${parsedEndpoint.hostname}).`
            : `Canonical MCP Registry slug "${expectedSlug}" aligns with ${alignmentHost} (reverse-DNS ${expectedReversePrefix}/*).`
          : `Canonical MCP Registry slug mismatch: expected reverse-DNS under "${expectedReversePrefix}/*" matching "${expectedSlug}" (card=${cardName ?? 'none'}, serverInfo=${serverName ?? 'none'}).`,
        details: {
          expected_slug: expectedSlug,
          expected_namespace: expectedReversePrefix,
          alignment_host: alignmentHost,
          ...(skipHostAlignment ? { host_alignment_skipped: true } : {}),
          server_card_name: cardName,
          server_info_name: serverName,
        },
      })
    } else if (observedReverseDns) {
      const validFormat = CANONICAL_MCP_REGISTRY_SLUG_RE.test(observedReverseDns)
      if (skipHostAlignment) {
        checks.push({
          id: 'mcp.registry_slug_alignment',
          passed: validFormat,
          ...(validFormat ? { skipped: true } : {}),
          severity: 'error',
          status_code: cardRes.status || 200,
          message: validFormat
            ? `Skipped reverse-DNS host alignment for "${observedReverseDns}" on preview/loopback host ${parsedEndpoint.hostname}.`
            : `Observed reverse-DNS slug "${observedReverseDns}" is not a valid canonical MCP Registry slug.`,
          details: {
            observed_slug: observedReverseDns,
            alignment_host: parsedEndpoint.hostname,
            host_alignment_skipped: true,
            server_card_name: cardName,
            server_info_name: serverName,
          },
        })
      } else {
        const domainAligned =
          validFormat && matchesReverseDnsHost(observedReverseDns, alignmentHost)
        checks.push({
          id: 'mcp.registry_slug_alignment',
          passed: validFormat && domainAligned,
          severity: 'error',
          status_code: cardRes.status || 200,
          message:
            validFormat && domainAligned
              ? `Canonical MCP Registry slug "${observedReverseDns}" aligns with host ${alignmentHost}.`
              : `Observed reverse-DNS slug "${observedReverseDns}" does not align with host ${alignmentHost} (expected "${expectedReversePrefix}/<server>").`,
          details: {
            observed_slug: observedReverseDns,
            expected_namespace: expectedReversePrefix,
            alignment_host: alignmentHost,
            server_card_name: cardName,
            server_info_name: serverName,
          },
        })
      }
    } else if (cardName) {
      checks.push({
        id: 'mcp.registry_slug_alignment',
        passed: false,
        severity: 'warning',
        status_code: cardRes.status,
        message: skipHostAlignment
          ? `Server card name "${cardName}" is not a canonical Official MCP Registry reverse-DNS slug (expected "<reverse-domain>/${cardName}"; host alignment skipped on preview/loopback host ${parsedEndpoint.hostname}).`
          : `Server card name "${cardName}" is not a canonical Official MCP Registry reverse-DNS slug (expected "${expectedReversePrefix}/${cardName}").`,
        details: {
          server_card_name: cardName,
          ...(skipHostAlignment
            ? {
                alignment_host: parsedEndpoint.hostname,
                host_alignment_skipped: true,
              }
            : {
                recommended_slug: `${expectedReversePrefix}/${cardName}`,
              }),
        },
      })
    }

    // Probe /.well-known/glama.json (and <mcpPath>/.well-known/glama.json)
    const rootGlama = await getWellKnown('/.well-known/glama.json')
    const mcpGlama =
      rootGlama.status !== 200 && mcpPath && mcpPath !== '/'
        ? await getWellKnown(`${mcpPath}/.well-known/glama.json`)
        : null
    const glamaRes = rootGlama.status === 200 ? rootGlama : mcpGlama
    if (glamaRes && glamaRes.status === 200 && glamaRes.json) {
      const hasClaim =
        typeof glamaRes.json.claim === 'string' && glamaRes.json.claim.trim().length > 0
      const hasSchema =
        glamaRes.json.$schema === 'https://glama.ai/mcp/schemas/connector.json'
      const hasLegacyMaintainers = Array.isArray(glamaRes.json.maintainers)
      if (hasClaim && hasSchema && !hasLegacyMaintainers) {
        checks.push({
          id: 'mcp.glama_claim_schema',
          passed: true,
          severity: 'warning',
          status_code: 200,
          message: 'Glama ownership manifest uses valid { claim, $schema } schema.',
        })
      } else {
        checks.push({
          id: 'mcp.glama_claim_schema',
          passed: false,
          severity: 'warning',
          status_code: 200,
          message:
            'Glama manifest uses legacy { maintainers } or invalid schema; Glama Claim Ownership requires exact { claim: "<token>", $schema: "https://glama.ai/mcp/schemas/connector.json" }.',
          details: {
            has_claim: hasClaim,
            has_schema: hasSchema,
            has_legacy_maintainers: hasLegacyMaintainers,
          },
        })
      }
    }
  }

  const normalizedChecks = withNormalizedCheckStatus(checks)
  return {
    url: endpointUrl,
    passed: normalizedChecks.every((c) => c.severity === 'warning' || c.passed),
    protocol_version: protocolVersion,
    server_name: serverName,
    registry_slug: resolvedRegistrySlug,
    tools_count: tools.length,
    tools,
    checks: normalizedChecks,
    latency_ms: Date.now() - startedAt,
  }
}

export async function handleQaMcp(ctx: CommandContext): Promise<CommandResult> {
  let endpointUrl = getStringFlag(ctx.flags, 'url')?.trim()
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  if (!endpointUrl && appId) {
    const linkedDomain = getLinkedApp(appId)?.domain
    if (linkedDomain && linkedDomain.trim()) {
      const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      endpointUrl = `https://${cleanHost}/api/mcp`
    }
  }
  if (!endpointUrl) {
    throw new CliExecutionError({
      code: 'MISSING_MCP_URL',
      category: 'args',
      reason: 'project qa mcp requires --url <endpoint> or --project <id> with a linked domain.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project qa mcp --url https://my-app.com/api/mcp --json',
    })
  }
  const tool = getStringFlag(ctx.flags, 'tool')?.trim()
  const skipAuthProbe = getBooleanFlag(ctx.flags, 'skip-auth-probe')
  const registrySlug = getStringFlag(ctx.flags, 'registry-slug')?.trim()
  const report = await runMcpComplianceProbe(endpointUrl, {
    tool,
    skipAuthProbe,
    registrySlug,
  })
  const projectDirCandidate = resolveQaProjectDir(ctx)
  const explicitEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
  const inferredEnv = inferSmokeTargetEnvFromUrl(
    endpointUrl,
    existsSync(projectDirCandidate) ? projectDirCandidate : undefined,
  )
  const mcpEnv: TargetEnv =
    explicitEnv === 'production' || explicitEnv === 'sandbox' || explicitEnv === 'local'
      ? explicitEnv
      : inferredEnv === 'production' || inferredEnv === 'sandbox' || inferredEnv === 'local'
        ? inferredEnv
        : 'local'
  const mcpVerificationScope: EvidenceVerificationScope =
    mcpEnv === 'production'
      ? 'production_readback'
      : mcpEnv === 'sandbox'
        ? 'sandbox_deployed'
        : 'local_miniflare'
  const mcpMeta = resolveProjectReceiptMetadata({
    dir: projectDirCandidate,
    env: mcpEnv,
    projectId: appId,
  })
  const res = report.passed
    ? okResult(QA_MCP_SPEC.id, report, { verdict: 'passed' })
    : gateFailedResult(
        QA_MCP_SPEC.id,
        report,
        `project qa mcp failed (${report.checks.filter((c) => !c.passed).length}/${report.checks.length} compliance check(s) failed).`,
        'QA_MCP_FAILED',
      )
  persistProjectEvidenceReceipt({
    dir: projectDirCandidate,
    fileName: `qa-mcp-${mcpEnv}.json`,
    dryRun: ctx.dryRun,
    receipt: {
      ...res.envelope,
      can_proceed: report.passed,
      ...mcpMeta,
      verification_scope: mcpVerificationScope,
      runtime_verified: report.passed,
    },
  })
  return res
}
