import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  compareSemver,
  DEFAULT_SDK_VERSION_POLICY,
  EXIT_CODES,
  SdkVersionPolicySchema,
  type CommandSpec,
  type SdkVersionPolicy,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandRegistry } from '../../core/registry.js'
import {
  extractPolicyFromPayload,
  fetchNpmLatestVersions,
  normalizeExactSemver,
  normalizeRawPolicyAliases,
  parseBlockedVersionsFlag,
  requestDashboardSdkPolicyJson,
  resolveSdkPolicyDashboardConfig,
  SDK_POLICY_PACKAGES,
  unpackPolicyPackageLines,
  validateSdkVersionPolicyOrdering,
} from '../project/version-policy.js'

const APP_POLICY_SHOW_SPEC: CommandSpec = {
  id: 'console.policy.show',
  path: ['console', 'policy', 'show'],
  summary: '[Console Global] Fetch active SDK & CLI dual-line version policy from AISaaS Console (or full multi-project compliance matrix with --matrix)',
  inputSchema: {
    type: 'object',
    properties: {
      matrix: {
        type: 'boolean',
        description: 'Fetch multi-site SDK compliance matrix, fleet summary, and policy history',
      },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        default: 'production',
        description: 'Target AISaaS Console environment (default: production)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      matrix: { type: 'boolean' },
      source: { type: 'string' },
      policy: { type: 'object' },
      package_lines: { type: 'array' },
      summary: { type: 'object' },
      sites: { type: 'array' },
      history: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting control-plane SDK/CLI version policy lines or fleet-wide site compliance matrix'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy show --json',
    'aisaaskit console policy show --matrix --env production --json',
  ],
}

const APP_POLICY_SET_SPEC: CommandSpec = {
  id: 'console.policy.set',
  path: ['console', 'policy', 'set'],
  summary: '[Console Global] Update AISaaS Console SDK & CLI version lines (latest, recommended, min_required, blocked_versions) with semver ordering validation',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Target AISaaS Console environment (required for remote write)',
      },
      file: { type: 'string', description: 'Optional full SDK version policy JSON file' },
      'cli-latest': { type: 'string', description: 'Set @aisaaskit/cli latest semver' },
      'cli-recommended': { type: 'string', description: 'Set @aisaaskit/cli recommended semver' },
      'cli-min': { type: 'string', description: 'Set @aisaaskit/cli min_required semver' },
      'cli-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/cli ("" or "none" to clear)',
      },
      'core-latest': { type: 'string', description: 'Set @aisaaskit/core latest semver' },
      'core-recommended': { type: 'string', description: 'Set @aisaaskit/core recommended semver' },
      'core-min': { type: 'string', description: 'Set @aisaaskit/core min_required semver' },
      'core-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/core ("" or "none" to clear)',
      },
      'kit-latest': { type: 'string', description: 'Set @aisaaskit/kit latest semver' },
      'kit-recommended': { type: 'string', description: 'Set @aisaaskit/kit recommended semver' },
      'kit-min': { type: 'string', description: 'Set @aisaaskit/kit min_required semver' },
      'kit-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/kit ("" or "none" to clear)',
      },
      'contracts-latest': { type: 'string', description: 'Set @aisaaskit/contracts latest semver' },
      'contracts-recommended': {
        type: 'string',
        description: 'Set @aisaaskit/contracts recommended semver',
      },
      'contracts-min': { type: 'string', description: 'Set @aisaaskit/contracts min_required semver' },
      'contracts-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/contracts ("" or "none" to clear)',
      },
      'agent-latest': { type: 'string', description: 'Set @aisaaskit/agent latest semver' },
      'agent-recommended': { type: 'string', description: 'Set @aisaaskit/agent recommended semver' },
      'agent-min': { type: 'string', description: 'Set @aisaaskit/agent min_required semver' },
      'agent-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/agent ("" or "none" to clear)',
      },
      'extractors-latest': { type: 'string', description: 'Set @aisaaskit/extractors latest semver' },
      'extractors-recommended': {
        type: 'string',
        description: 'Set @aisaaskit/extractors recommended semver',
      },
      'extractors-min': { type: 'string', description: 'Set @aisaaskit/extractors min_required semver' },
      'extractors-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/extractors ("" or "none" to clear)',
      },
      'game-sdk-latest': { type: 'string', description: 'Set @aisaaskit/game-sdk latest semver' },
      'game-sdk-recommended': {
        type: 'string',
        description: 'Set @aisaaskit/game-sdk recommended semver',
      },
      'game-sdk-min': { type: 'string', description: 'Set @aisaaskit/game-sdk min_required semver' },
      'game-sdk-blocked': {
        type: 'string',
        description: 'Comma-separated blocked versions for @aisaaskit/game-sdk ("" or "none" to clear)',
      },
      note: { type: 'string', description: 'Audit note recorded in SDK policy history' },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      source: { type: 'string' },
      policy: { type: 'object' },
      proposed_policy: { type: 'object' },
      package_lines: { type: 'array' },
      history_id: { type: ['string', 'number', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Advancing recommended/min_required SDK lines or blocking a broken published version'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy set --env production --core-recommended 0.3.26 --kit-recommended 0.3.26 --dry-run --json',
    'aisaaskit console policy set --env production --kit-blocked 0.1.1 --note "Block 0.1.1 regression"',
  ],
}

const APP_POLICY_SYNC_SPEC: CommandSpec = {
  id: 'console.policy.sync',
  path: ['console', 'policy', 'sync'],
  summary: '[Console Global] Sync @aisaaskit/{cli,core,kit,contracts,agent,extractors,game-sdk} latest dist-tags from npm registry into AISaaS Console SDK version policy',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Target AISaaS Console environment (required for remote write)',
      },
      'promote-recommended': {
        type: 'boolean',
        description: 'Also advance recommended line to match npm latest',
      },
      'enforce-cli': {
        type: 'boolean',
        default: false,
        description:
          'Explicitly raise @aisaaskit/cli min_required to latest while keeping @aisaaskit/core and @aisaaskit/kit min_required unchanged (default: false — regular releases only update latest/recommended as soft prompts; pass --enforce-cli only when a hard minimum CLI version is required)',
      },
      'no-enforce-cli': {
        type: 'boolean',
        description:
          'Do not raise @aisaaskit/cli min_required during console policy sync (already the default; overrides --enforce-cli)',
      },
      note: { type: 'string', description: 'Optional audit reason recorded in policy history' },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      changed: { type: 'boolean' },
      npm_latest: { type: 'object' },
      policy: { type: 'object' },
      proposed_policy: { type: 'object' },
      package_lines: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Syncing newly published @aisaaskit/* npm versions into the AISaaS Console control-plane policy'],
  avoidWhen: [],
  examples: [
    'aisaaskit console policy sync --env production --dry-run --json',
    'aisaaskit console policy sync --env production --promote-recommended --note "Release 0.3.26"',
  ],
}


export function registerSdkPolicyCommands(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')
  registry.register(
    APP_POLICY_SHOW_SPEC,
    async (ctx) => {
      const explicitEnv = getStringFlag(ctx.flags, 'env')
      if (explicitEnv !== undefined && explicitEnv !== 'production' && explicitEnv !== 'sandbox') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${explicitEnv}". Expected production or sandbox.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const matrix = getBooleanFlag(ctx.flags, 'matrix')
      const resolved = resolveSdkPolicyDashboardConfig({
        flags: ctx.flags,
        url: getStringFlag(ctx.flags, 'url'),
        token: getStringFlag(ctx.flags, 'token'),
        ...(explicitEnv ? { env: explicitEnv } : {}),
      })
      const env = explicitEnv ?? resolved.env
      const { baseUrl, token, workspaceId, contextName, allowInsecureHttp } = resolved
      const path = matrix
        ? `/v1/control/sdk-policy/matrix?env=${encodeURIComponent(env)}`
        : '/v1/control/sdk-policy'
      const raw = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        workspaceId,
        contextName,
        allowInsecureHttp,
        method: 'GET',
        path,
      })
      const policy = extractPolicyFromPayload(raw)
      const packageLines = unpackPolicyPackageLines(policy)
      const source =
        typeof raw.source === 'string' && raw.source.trim()
          ? raw.source.trim()
          : 'control_plane'

      if (matrix) {
        return okResult(APP_POLICY_SHOW_SPEC.id, {
          env,
          matrix: true,
          source,
          policy,
          package_lines: packageLines,
          summary:
            raw.summary && typeof raw.summary === 'object' && !Array.isArray(raw.summary)
              ? raw.summary
              : {},
          sites: Array.isArray(raw.sites) ? raw.sites : [],
          history: Array.isArray(raw.history) ? raw.history : [],
        })
      }

      return okResult(APP_POLICY_SHOW_SPEC.id, {
        env,
        matrix: false,
        source,
        policy,
        package_lines: packageLines,
      })
    },
    { service: 'console', owner: 'builtin' },
  )

  registry.register(
    APP_POLICY_SET_SPEC,
    async (ctx) => {
      const env = getStringFlag(ctx.flags, 'env')
      if (env !== 'production' && env !== 'sandbox') {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'console policy set requires --env <production|sandbox>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const fileFlag = getStringFlag(ctx.flags, 'file')
      const note = getStringFlag(ctx.flags, 'note')
      const flagSpecs = [
        { pkg: '@aisaaskit/cli' as const, prefix: 'cli' },
        { pkg: '@aisaaskit/core' as const, prefix: 'core' },
        { pkg: '@aisaaskit/kit' as const, prefix: 'kit' },
        { pkg: '@aisaaskit/contracts' as const, prefix: 'contracts' },
        { pkg: '@aisaaskit/agent' as const, prefix: 'agent' },
        { pkg: '@aisaaskit/extractors' as const, prefix: 'extractors' },
        { pkg: '@aisaaskit/game-sdk' as const, prefix: 'game-sdk' },
      ]

      const hasPerPackageFlag = flagSpecs.some(({ prefix }) =>
        ['latest', 'recommended', 'min', 'min-required', 'blocked'].some(
          (suffix) => ctx.flags[`${prefix}-${suffix}`] !== undefined,
        ),
      )

      if (!fileFlag && !hasPerPackageFlag) {
        throw new CliExecutionError({
          code: 'MISSING_POLICY_CHANGES',
          category: 'args',
          reason:
            'console policy set requires --file <policy.json> or at least one package flag (--cli-*, --core-*, --kit-*, --contracts-*, --agent-*, --extractors-*, --game-sdk-*).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const { baseUrl, token, workspaceId, contextName, allowInsecureHttp } =
        resolveSdkPolicyDashboardConfig({
          flags: ctx.flags,
          url: getStringFlag(ctx.flags, 'url'),
          token: getStringFlag(ctx.flags, 'token'),
          env,
        })

      let basePolicy: SdkVersionPolicy
      if (fileFlag) {
        const absFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absFile)) {
          throw new CliExecutionError({
            code: 'POLICY_FILE_NOT_FOUND',
            category: 'args',
            reason: `Policy file "${absFile}" does not exist.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(readFileSync(absFile, 'utf8'))
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_SDK_VERSION_POLICY',
            category: 'args',
            reason: `Failed to parse JSON from "${absFile}": ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        basePolicy = SdkVersionPolicySchema.parse(normalizeRawPolicyAliases(parsedJson))
      } else if (ctx.dryRun && !baseUrl) {
        basePolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
      } else {
        const remoteRaw = await requestDashboardSdkPolicyJson({
          env,
          baseUrl,
          token,
          workspaceId,
          contextName,
          allowInsecureHttp,
          method: 'GET',
          path: '/v1/control/sdk-policy',
        })
        basePolicy = extractPolicyFromPayload(remoteRaw)
      }

      const mergedPackages = structuredClone(basePolicy.packages)
      for (const { pkg, prefix } of flagSpecs) {
        const latestFlag = getStringFlag(ctx.flags, `${prefix}-latest`)
        const recFlag = getStringFlag(ctx.flags, `${prefix}-recommended`)
        const minFlag =
          getStringFlag(ctx.flags, `${prefix}-min`) ??
          getStringFlag(ctx.flags, `${prefix}-min-required`)
        const blockedList = parseBlockedVersionsFlag(
          ctx.flags[`${prefix}-blocked`],
          `${prefix}-blocked`,
        )

        if (
          latestFlag === undefined &&
          recFlag === undefined &&
          minFlag === undefined &&
          blockedList === undefined
        ) {
          continue
        }

        const line =
          mergedPackages[pkg] ??
          structuredClone(
            DEFAULT_SDK_VERSION_POLICY.packages[pkg] ?? mergedPackages['@aisaaskit/core'],
          )
        mergedPackages[pkg] = line

        if (latestFlag !== undefined) {
          line.latest = normalizeExactSemver(latestFlag, `--${prefix}-latest`)
        }
        if (recFlag !== undefined) {
          line.recommended = normalizeExactSemver(
            recFlag,
            `--${prefix}-recommended`,
          )
        }
        if (minFlag !== undefined) {
          line.min_required = normalizeExactSemver(minFlag, `--${prefix}-min`)
        }
        if (blockedList !== undefined) {
          line.blocked_versions = blockedList
        }
      }

      const nextPolicy = validateSdkVersionPolicyOrdering({
        ...basePolicy,
        updated_at: hasPerPackageFlag ? new Date().toISOString() : basePolicy.updated_at,
        packages: mergedPackages,
      })

      if (ctx.dryRun) {
        return okResult(
          APP_POLICY_SET_SPEC.id,
          {
            dry_run: true,
            env,
            note: note ?? null,
            proposed_policy: nextPolicy,
            package_lines: unpackPolicyPackageLines(nextPolicy),
          },
          { verdict: 'passed' },
        )
      }

      const resp = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        workspaceId,
        contextName,
        allowInsecureHttp,
        method: 'PUT',
        path: '/v1/control/sdk-policy',
        body: { policy: nextPolicy, note },
      })
      const savedPolicy = extractPolicyFromPayload(resp, nextPolicy)

      return okResult(
        APP_POLICY_SET_SPEC.id,
        {
          ok: true,
          env,
          source:
            typeof resp.source === 'string' && resp.source.trim()
              ? resp.source.trim()
              : 'control_plane',
          policy: savedPolicy,
          package_lines: unpackPolicyPackageLines(savedPolicy),
          history_id: resp.history_id ?? null,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'console', owner: 'builtin' },
  )

  registry.register(
    APP_POLICY_SYNC_SPEC,
    async (ctx) => {
      const env = getStringFlag(ctx.flags, 'env')
      if (env !== 'production' && env !== 'sandbox') {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'console policy sync requires --env <production|sandbox>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const promoteRecommended = getBooleanFlag(ctx.flags, 'promote-recommended')
      const noEnforceCli = getBooleanFlag(ctx.flags, 'no-enforce-cli')
      const explicitEnforceCli = ctx.flags['enforce-cli']
      const enforceCli =
        !noEnforceCli &&
        (explicitEnforceCli === undefined ? false : getBooleanFlag(ctx.flags, 'enforce-cli'))
      const shouldRaiseCliMin = enforceCli
      const note = getStringFlag(ctx.flags, 'note')
      const { baseUrl, token, workspaceId, contextName, allowInsecureHttp } =
        resolveSdkPolicyDashboardConfig({
          flags: ctx.flags,
          url: getStringFlag(ctx.flags, 'url'),
          token: getStringFlag(ctx.flags, 'token'),
          env,
        })

      if (ctx.dryRun) {
        const npmLatest = await fetchNpmLatestVersions()
        let currentPolicy: SdkVersionPolicy
        if (baseUrl) {
          const remoteRaw = await requestDashboardSdkPolicyJson({
            env,
            baseUrl,
            token,
            workspaceId,
            contextName,
            allowInsecureHttp,
            method: 'GET',
            path: '/v1/control/sdk-policy',
          })
          currentPolicy = extractPolicyFromPayload(remoteRaw)
        } else {
          currentPolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
        }

        const nextPackages = structuredClone(currentPolicy.packages)
        let changed = false
        for (const pkg of SDK_POLICY_PACKAGES) {
          const npmVer = npmLatest[pkg]
          if (!npmVer) continue
          const line =
            nextPackages[pkg] ??
            structuredClone(
              DEFAULT_SDK_VERSION_POLICY.packages[pkg] ?? nextPackages['@aisaaskit/core'],
            )
          nextPackages[pkg] = line
          if (compareSemver(npmVer, line.latest) > 0) {
            line.latest = npmVer
            changed = true
          }
          if (promoteRecommended && compareSemver(line.latest, line.recommended) > 0) {
            line.recommended = line.latest
            changed = true
          }
        }
        if (shouldRaiseCliMin) {
          const cliLine = nextPackages['@aisaaskit/cli']
          if (compareSemver(cliLine.latest, cliLine.recommended) > 0) {
            cliLine.recommended = cliLine.latest
            changed = true
          }
          if (compareSemver(cliLine.latest, cliLine.min_required) > 0) {
            cliLine.min_required = cliLine.latest
            changed = true
          }
        }

        const proposedPolicy = validateSdkVersionPolicyOrdering({
          ...currentPolicy,
          updated_at: changed ? new Date().toISOString() : currentPolicy.updated_at,
          packages: nextPackages,
        })

        return okResult(
          APP_POLICY_SYNC_SPEC.id,
          {
            dry_run: true,
            env,
            changed,
            promote_recommended: promoteRecommended,
            enforce_cli: shouldRaiseCliMin,
            npm_latest: npmLatest,
            proposed_policy: proposedPolicy,
            package_lines: unpackPolicyPackageLines(proposedPolicy),
          },
          { verdict: 'passed' },
        )
      }

      const resp = await requestDashboardSdkPolicyJson({
        env,
        baseUrl,
        token,
        workspaceId,
        contextName,
        allowInsecureHttp,
        method: 'POST',
        path: '/v1/control/sdk-policy/sync-npm',
        body: { promote_recommended: promoteRecommended, note },
      })
      let policy = extractPolicyFromPayload(resp)
      let changed = Boolean(resp.changed)

      if (shouldRaiseCliMin) {
        const cliLine = policy.packages['@aisaaskit/cli']
        if (
          compareSemver(cliLine.latest, cliLine.min_required) > 0 ||
          compareSemver(cliLine.latest, cliLine.recommended) > 0
        ) {
          const enforcedPackages = structuredClone(policy.packages)
          enforcedPackages['@aisaaskit/cli'].recommended = enforcedPackages['@aisaaskit/cli'].latest
          enforcedPackages['@aisaaskit/cli'].min_required = enforcedPackages['@aisaaskit/cli'].latest
          const enforcedPolicy = validateSdkVersionPolicyOrdering({
            ...policy,
            updated_at: new Date().toISOString(),
            packages: enforcedPackages,
          })
          const putResp = await requestDashboardSdkPolicyJson({
            env,
            baseUrl,
            token,
            workspaceId,
            contextName,
            allowInsecureHttp,
            method: 'PUT',
            path: '/v1/control/sdk-policy',
            body: {
              policy: enforcedPolicy,
              note: note
                ? `${note} (enforce @aisaaskit/cli min_required=${enforcedPackages['@aisaaskit/cli'].min_required})`
                : `Enforce @aisaaskit/cli min_required=${enforcedPackages['@aisaaskit/cli'].min_required}`,
            },
          })
          policy = extractPolicyFromPayload(putResp)
          changed = true
        }
      }

      return okResult(
        APP_POLICY_SYNC_SPEC.id,
        {
          changed,
          env,
          promote_recommended: promoteRecommended,
          enforce_cli: shouldRaiseCliMin,
          npm_latest:
            resp.npm_latest && typeof resp.npm_latest === 'object' ? resp.npm_latest : {},
          policy,
          package_lines: unpackPolicyPackageLines(policy),
          ...(resp.history_id !== undefined ? { history_id: resp.history_id } : {}),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'console', owner: 'builtin' },
  )
}

