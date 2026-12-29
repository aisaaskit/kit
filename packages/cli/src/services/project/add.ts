import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CliExecutionError, type CommandResult, okResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import { parseYaml, stringifyYaml } from '../../core/yaml.js'
import {
  addAgentCapability,
  addCreditsCapability,
  addEmailCapability,
  addExtensionCapability,
  addMcpServerCapability,
  capabilityReport,
  verifyExtensionArchiveRoot,
} from './capabilities/index.js'
import { APP_CAPABILITIES, type AppCapability, EXTRACTOR_CAPABILITY_ALIASES } from './types.js'
import { APP_ADD_SPEC } from './specs.js'
import { scaffoldMlWorkspace, updateConfigCapabilities } from './shared.js'
import { addExtractorCapability, parseExtractorModules } from './extractors.js'

export function handleProjectAdd(ctx: CommandContext): CommandResult {
  const capRaw = getStringFlag(ctx.flags, 'capability') ?? ctx.positionals[0]
  if (!capRaw) {
    throw new CliExecutionError({
      code: 'MISSING_CAPABILITY',
      category: 'args',
      reason: `project add requires a capability (${[...APP_CAPABILITIES, 'extractor'].join(' | ')}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add billing --dir ./my-app --json or aisaaskit project add extractor --modules video,comments,web --json',
    })
  }

  const normalizedCap = capRaw.trim().toLowerCase()
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const withSandbox = getBooleanFlag(ctx.flags, 'with-sandbox')
  const sandboxProviderRaw = getStringFlag(ctx.flags, 'sandbox-provider')?.trim().toLowerCase()
  const updateUi = getBooleanFlag(ctx.flags, 'update-ui')

  if (sandboxProviderRaw && normalizedCap !== 'agent') {
    throw new CliExecutionError({
      code: 'INVALID_CAPABILITY_FLAG',
      category: 'args',
      reason: `--sandbox-provider is only supported when adding the "agent" capability (got "${capRaw}").`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add agent --with-sandbox --sandbox-provider e2b --dir ./my-app --json',
    })
  }

  if (
    sandboxProviderRaw &&
    sandboxProviderRaw !== 'auto' &&
    sandboxProviderRaw !== 'e2b' &&
    sandboxProviderRaw !== 'cloudflare' &&
    sandboxProviderRaw !== 'http'
  ) {
    throw new CliExecutionError({
      code: 'INVALID_SANDBOX_PROVIDER',
      category: 'args',
      reason: `Invalid --sandbox-provider "${sandboxProviderRaw}". Expected one of: auto, e2b, cloudflare, http.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (withSandbox && normalizedCap !== 'agent') {
    throw new CliExecutionError({
      code: 'INVALID_CAPABILITY_FLAG',
      category: 'args',
      reason: `--with-sandbox is only supported when adding the "agent" capability (got "${capRaw}").`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add agent --with-sandbox --dir ./my-app --json',
    })
  }

  if (updateUi && normalizedCap !== 'agent') {
    throw new CliExecutionError({
      code: 'INVALID_CAPABILITY_FLAG',
      category: 'args',
      reason: `--update-ui is only supported when updating the "agent" capability (got "${capRaw}").`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add agent --update-ui --dir ./my-app --json',
    })
  }

  if (normalizedCap === 'agent') {
    const force = getBooleanFlag(ctx.flags, 'force')
    const sandboxProvider = sandboxProviderRaw as
      | 'auto'
      | 'e2b'
      | 'cloudflare'
      | 'http'
      | undefined
    const result = addAgentCapability(dir, {
      withSandbox: withSandbox || Boolean(sandboxProvider),
      ...(sandboxProvider ? { sandboxProvider } : {}),
      updateUi,
      dryRun: ctx.dryRun,
      force,
    })
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (normalizedCap === 'credits') {
    const force = getBooleanFlag(ctx.flags, 'force')
    const result = addCreditsCapability(dir, { dryRun: ctx.dryRun, force })
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (normalizedCap === 'email') {
    const force = getBooleanFlag(ctx.flags, 'force')
    const result = addEmailCapability(dir, { dryRun: ctx.dryRun, force })
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (normalizedCap === 'mcp-server' || normalizedCap === 'mcp_server') {
    const force = getBooleanFlag(ctx.flags, 'force')
    const withUserKeys = getBooleanFlag(ctx.flags, 'with-user-keys')
    const result = addMcpServerCapability(dir, { dryRun: ctx.dryRun, force, withUserKeys })
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (
    normalizedCap === 'extension' ||
    normalizedCap === 'chrome-extension' ||
    normalizedCap === 'chrome_extension'
  ) {
    const force = getBooleanFlag(ctx.flags, 'force')
    const result = addExtensionCapability(dir, { dryRun: ctx.dryRun, force })
    const extDirCandidate = resolve(dir, 'extension')
    const archiveCheck =
      !ctx.dryRun && existsSync(extDirCandidate)
        ? verifyExtensionArchiveRoot(extDirCandidate)
        : null
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        ...(archiveCheck ? { archive_root_check: archiveCheck } : {}),
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (EXTRACTOR_CAPABILITY_ALIASES.has(normalizedCap)) {
    const force = getBooleanFlag(ctx.flags, 'force')
    const modules = parseExtractorModules(getStringFlag(ctx.flags, 'modules'))
    const result = addExtractorCapability(dir, { modules, dryRun: ctx.dryRun, force })
    return okResult(
      APP_ADD_SPEC.id,
      {
        ...result,
        runtime_verified: false,
      },
      {
        verdict: ctx.dryRun
          ? result.already_enabled
            ? 'passed'
            : 'inconclusive'
          : result.state === 'installed'
            ? 'passed'
            : 'inconclusive',
        notices: result.notices,
      },
    )
  }

  if (!APP_CAPABILITIES.includes(capRaw as AppCapability)) {
    throw new CliExecutionError({
      code: 'INVALID_CAPABILITY',
      category: 'args',
      reason: `Unknown capability "${capRaw}". Expected one of: ${[...APP_CAPABILITIES, 'extractor', 'extractors', 'media'].join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const capability = capRaw as AppCapability
  const configPath = resolve(dir, 'aisaas.config.ts')
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')

  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const modifiedFiles: string[] = []
  const requested: AppCapability[] = capability === 'billing' ? ['auth', 'billing'] : [capability]
  const capabilitiesSet = new Set<string>()
  let configAlready = false
  let profileAlready = false

  if (existsSync(configPath)) {
    const orig = readFileSync(configPath, 'utf8')
    let updated=updateConfigCapabilities(orig,requested[0]!)
    for(const dependency of requested.slice(1))updated=updateConfigCapabilities(updated.next,dependency)
    updated.alreadyPresent=updated.next===orig
    for (const c of updated.capabilities) capabilitiesSet.add(c)
    configAlready = updated.alreadyPresent
    if (!updated.alreadyPresent) {
      if (!ctx.dryRun) {
        writeFileSync(configPath, updated.next, 'utf8')
      }
      modifiedFiles.push('aisaas.config.ts')
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    profileAlready = requested.every(c=>existingCaps.includes(c))
    const nextCaps = Array.from(new Set([...existingCaps,...requested]))
    for (const c of nextCaps) capabilitiesSet.add(c)
    if (!profileAlready) {
      profile.capabilities = nextCaps
      if (!ctx.dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      modifiedFiles.push('.aisaas/profile.yaml')
    }
  }

  if (capability === 'ml') {
    for (const f of scaffoldMlWorkspace(dir, ctx.dryRun)) {
      if (!modifiedFiles.includes(f)) modifiedFiles.push(f)
    }
  }

  const billingModelRaw = getStringFlag(ctx.flags, 'model')?.trim().toLowerCase()
  if (billingModelRaw && capability !== 'billing') {
    throw new CliExecutionError({
      code: 'INVALID_CAPABILITY_FLAG',
      category: 'args',
      reason: `--model is only supported when adding the "billing" capability (got "${capRaw}").`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add billing --model plan-a-credits --dir ./my-app --json',
    })
  }
  if (billingModelRaw && billingModelRaw !== 'plan-a-credits' && billingModelRaw !== 'classic') {
    throw new CliExecutionError({
      code: 'INVALID_BILLING_MODEL',
      category: 'args',
      reason: `Invalid --model "${billingModelRaw}". Expected one of: plan-a-credits, classic.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let creditsScaffold: ReturnType<typeof addCreditsCapability> | null = null
  const extraNextSteps: string[] = []
  if (capability === 'billing' && billingModelRaw === 'plan-a-credits') {
    const force = getBooleanFlag(ctx.flags, 'force')
    creditsScaffold = addCreditsCapability(dir, { dryRun: ctx.dryRun, force })
    for (const f of creditsScaffold.files_written) {
      if (!modifiedFiles.includes(f)) modifiedFiles.push(f)
    }
    capabilitiesSet.add('credits')
    extraNextSteps.push(
      'Wire `hooks: createProjectCreditsHooks()` into `createCommerce({ ..., hooks: createProjectCreditsHooks() })` in `server/commerce.ts`, expose `GET /api/credits` and `POST /api/credits/checkout` (return 405 on GET), and render the Credits balance panel in `/account`.',
    )
  }

  const installation = capabilityReport(dir, capability)
  const alreadyEnabled =
    modifiedFiles.length === 0 &&
    (existsSync(configPath) ? configAlready : true) &&
    (existsSync(profilePath) ? profileAlready : true)

  const capabilityEnvMap: Partial<Record<AppCapability, string[]>> = {
    auth: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    billing: [
      'PADDLE_ENV',
      'PADDLE_API_KEY',
      'PADDLE_WEBHOOK_SECRET',
      'PADDLE_PRICE_ID',
      'PADDLE_CLIENT_TOKEN',
    ],
  }
  const capabilityScaffoldCandidates: Partial<Record<AppCapability, string[]>> = {
    auth: [
      'server/commerce.ts',
      'server/workspace.ts',
      'database/migrations/0002_accounts.sql',
      'web/src/pages/LoginPage.tsx',
      'web/src/pages/login.astro',
    ],
    billing: [
      'server/commerce.ts',
      'server/workspace.ts',
      'database/migrations/0003_commerce.sql',
    ],
  }
  const requiredEnvVars = capabilityEnvMap[capability]
  const scaffoldCandidates = capabilityScaffoldCandidates[capability]
  const alreadyScaffoldedFiles = scaffoldCandidates
    ? scaffoldCandidates.filter((f) => existsSync(resolve(dir, f)))
    : undefined

  const verdict = ctx.dryRun
    ? installation.missing.length === 0
      ? 'passed'
      : 'inconclusive'
    : installation.state === 'installed'
      ? 'passed'
      : 'inconclusive'

  return okResult(
    APP_ADD_SPEC.id,
    {
      dir,
      capability,
      ...(billingModelRaw ? { model: billingModelRaw } : {}),
      ...(creditsScaffold
        ? {
            credits_scaffold: {
              migration_file: creditsScaffold.migration_file,
              files_written: creditsScaffold.files_written,
              state: creditsScaffold.state,
            },
          }
        : {}),
      ...(extraNextSteps.length > 0 ? { next_steps: extraNextSteps } : {}),
      dry_run: ctx.dryRun,
      already_enabled: alreadyEnabled,
      ...installation,
      ...(ctx.dryRun && !alreadyEnabled ? { state: 'planned' } : {}),
      ...(requiredEnvVars ? { required_env_vars: requiredEnvVars } : {}),
      ...(alreadyScaffoldedFiles ? { already_scaffolded_files: alreadyScaffoldedFiles } : {}),
      runtime_verified: false,
      capabilities: Array.from(capabilitiesSet),
      modified_files: modifiedFiles,
    },
    { verdict },
  )
}
