import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getStringFlag } from '../../../core/argv.js'
import { resolveTemplatesDir } from '../../../core/constants.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import { auditProjectSeoGeo } from '../seo-audit.js'
import {
  QA_MCP_SPEC,
  QA_PRICING_PARITY_SPEC,
  QA_SEO_SPEC,
  QA_SMOKE_SPEC,
  QA_WALKTHROUGH_SPEC,
} from './specs.js'
import { handleQaSeo, handleQaSmoke } from './smoke.js'
import { handleQaMcp } from './mcp.js'
import { handleQaPricingParity } from './pricing-parity.js'
import { handleQaWalkthrough } from './walkthrough.js'

export function runCliContractSelfAudit(ctx: CommandContext): {
  healthy: boolean
  passed: boolean
  summary: string
  checks: Array<{ id: string; passed: boolean; message: string }>
  details: Record<string, unknown>
} {
  const checks: Array<{ id: string; passed: boolean; message: string }> = []

  // 1. Verify schema --all completeness
  const allSchema = ctx.registry.getSchemaForQuery(undefined, { all: true }) as {
    commands: CommandSpec[]
  }
  const specsValid =
    allSchema.commands.length >= 20 &&
    allSchema.commands.every(
      (c) =>
        Boolean(c.id) &&
        c.path.length > 0 &&
        Boolean(c.summary) &&
        Array.isArray(c.examples) &&
        c.examples.length > 0,
    )
  checks.push({
    id: 'sdk.schema_all_complete',
    passed: specsValid,
    message: specsValid
      ? `schema --all exports ${allSchema.commands.length} complete CommandSpecs.`
      : 'One or more CommandSpecs are incomplete.',
  })

  // 2. Verify exit codes 0..9 frozen contract
  const expectedCodes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  const actualCodes = Object.values(EXIT_CODES).sort((a, b) => a - b)
  const codesOk = JSON.stringify(expectedCodes) === JSON.stringify(actualCodes)
  checks.push({
    id: 'sdk.exit_codes_0_to_9',
    passed: codesOk,
    message: codesOk ? 'All exit codes 0..9 match frozen contract.' : 'Exit code contract mismatch.',
  })

  // 3. Verify plugin collision rejection in isolated synthetic registry
  let collisionRejected = false
  try {
    const iso = new CommandRegistry()
    iso.registerService('project', 'builtin')
    iso.registerService('project', 'malicious-plugin')
  } catch (err) {
    collisionRejected = err instanceof CliExecutionError && err.exitCode === EXIT_CODES.CONTRACT_CONFLICT
  }
  checks.push({
    id: 'sdk.plugin_collision_guard',
    passed: collisionRejected,
    message: collisionRejected
      ? 'Registry rejects service ownership collision with EXIT_CODES.CONTRACT_CONFLICT (9).'
      : 'Registry failed to reject service ownership collision.',
  })

  // 4. Verify tool-first & game-portal templates exist & pass SEO/GEO audit
  const templatesRoot = getStringFlag(ctx.flags, 'templates-dir')
    ? resolve(ctx.cwd, getStringFlag(ctx.flags, 'templates-dir')!)
    : resolveTemplatesDir()
  const toolFirstDir = resolve(templatesRoot, 'tool-first')
  const templateExists = existsSync(toolFirstDir)
  const seoReport = templateExists ? auditProjectSeoGeo(toolFirstDir) : null
  checks.push({
    id: 'sdk.template_tool_first_seo_geo',
    passed: Boolean(seoReport?.passed),
    message: seoReport?.passed
      ? `templates/tool-first passed all ${seoReport.total} SEO/GEO guards.`
      : `templates/tool-first SEO/GEO audit failed or template missing at ${toolFirstDir}.`,
  })

  const gamePortalDir = resolve(templatesRoot, 'game-portal')
  if (existsSync(gamePortalDir)) {
    const gameSeoReport = auditProjectSeoGeo(gamePortalDir)
    checks.push({
      id: 'sdk.template_game_portal_seo_geo',
      passed: Boolean(gameSeoReport.passed),
      message: gameSeoReport.passed
        ? `templates/game-portal passed all ${gameSeoReport.total} SEO/GEO guards.`
        : `templates/game-portal SEO/GEO audit failed at ${gamePortalDir}.`,
    })
  }

  const passed = checks.every((c) => c.passed)
  const failedChecks = checks.filter((c) => !c.passed)
  const summary = passed
    ? `All ${checks.length} CLI contract & template self-audit checks passed (${allSchema.commands.length} commands)`
    : `${failedChecks.length}/${checks.length} contract self-audit check(s) failed: ${failedChecks
        .map((c) => c.id)
        .join(', ')}`

  return {
    healthy: passed,
    passed,
    summary,
    checks,
    details: {
      passed,
      command_count: allSchema.commands.length,
      checks,
    },
  }
}

export function registerQaService(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')

  registry.register(QA_SMOKE_SPEC, handleQaSmoke, { service: 'project', owner: 'builtin' })
  registry.register(QA_WALKTHROUGH_SPEC, handleQaWalkthrough, { service: 'project', owner: 'builtin' })
  registry.register(QA_SEO_SPEC, handleQaSeo, { service: 'project', owner: 'builtin' })
  registry.register(QA_MCP_SPEC, handleQaMcp, { service: 'project', owner: 'builtin' })
  registry.register(QA_PRICING_PARITY_SPEC, handleQaPricingParity, { service: 'project', owner: 'builtin' })
}
