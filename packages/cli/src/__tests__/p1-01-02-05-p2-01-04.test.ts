import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { CommandRegistry } from '../core/registry.js'
import { createCliRuntime, handleMcpRpcMessage, runCli } from '../index.js'
import {
  evaluateCommercialKillGates,
  evaluateProductDemandDecision,
} from '../services/discover/index.js'
import {
  evaluatePlatformEvolutionExperiment,
  type MetaNextReport,
  type PlatformEvalSnapshot,
} from '../services/ops/meta.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const AISAASKIT_BIN = resolve(REPO_ROOT, 'packages', 'aisaaskit', 'bin.js')
const CREATE_AISAASKIT_BIN = resolve(REPO_ROOT, 'packages', 'create-aisaaskit', 'bin.js')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P1-01: Contract parity across registry, schema, help, MCP & entrypoints', () => {
  const TWELVE_EXPLICIT_ENV_COMMANDS: ReadonlyArray<{ id: string; argv: string[] }> = [
    { id: 'console.collector.delete', argv: ['console', 'collector', 'delete', '--id', 'c1'] },
    { id: 'console.cred.delete', argv: ['console', 'cred', 'delete', '--key', 'demo_key'] },
    { id: 'growth.distribution.delete', argv: ['growth', 'distribution', 'delete', '--project', 'demo', '--id', 'd1'] },
    { id: 'growth.email.campaign', argv: ['growth', 'email', 'campaign', '--project', 'demo', '--subject', 'hi', '--body', 'hi'] },
    { id: 'growth.outreach.followup', argv: ['growth', 'outreach', 'followup', '--project', 'demo'] },
    { id: 'growth.outreach.send', argv: ['growth', 'outreach', 'send', '--project', 'demo'] },
    { id: 'growth.mail.send', argv: ['growth', 'mail', 'send', '--to', 'a@example.com', '--subject', 'hi', '--body', 'hi'] },
    { id: 'ops.cluster.remove', argv: ['ops', 'cluster', 'remove', '--id', 'w1'] },
    { id: 'skill.publish', argv: ['skill', 'publish', 'aisaaskit-dev'] },
    { id: 'skill.rollback', argv: ['skill', 'rollback', 'aisaaskit-dev', '--version', '1.0.0'] },
    { id: 'discover.wiki.source.remove', argv: ['discover', 'wiki', 'source', 'remove', '--id', 's1'] },
    { id: 'console.workspace.invite', argv: ['console', 'workspace', 'invite', '--email', 'dev@example.com'] },
  ]

  it('enforces single-source-of-truth --env parity across schema --all, --help, and runtime MISSING_REQUIRED_ENV for all 12 commands', async () => {
    const schemaAllRes = await runCli(['schema', '--all', '--json'], { cwd: REPO_ROOT })
    expect(schemaAllRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaAllData = JSON.parse(schemaAllRes.stdout).data as {
      commands: Array<{
        id: string
        path: string[]
        supports: { dryRun: boolean }
        inputSchema: {
          properties?: { env?: { default?: unknown; description?: string } }
          required?: string[]
        }
      }>
    }
    const byId = new Map(schemaAllData.commands.map((c) => [c.id, c]))

    // Stub fetch so any accidental remote side effect would fail immediately
    let fetchCalls = 0
    vi.stubGlobal('fetch', async () => {
      fetchCalls++
      throw new Error('Unexpected remote fetch when --env is omitted')
    })

    for (const item of TWELVE_EXPLICIT_ENV_COMMANDS) {
      const spec = byId.get(item.id)
      expect(spec, `Missing ${item.id} in schema --all`).toBeDefined()
      expect(spec!.inputSchema.properties?.env?.default, `${item.id} must not claim default env`).toBeUndefined()
      expect(spec!.inputSchema.required ?? [], `${item.id} must list env in required`).toContain('env')
      expect(spec!.inputSchema.properties?.env?.description ?? '').not.toMatch(/\(default(?:s)?\s*(?::|to)\s*[^)]*production/i)

      // Human --help must render --env as required
      const helpRes = await runCli([...spec!.path, '--help'], { cwd: REPO_ROOT })
      expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
      expect(helpRes.stdout).toMatch(/--env\s+\S+\s+required/)

      // Omitting --env must fail with MISSING_REQUIRED_ENV (zero side effects)
      const execArgs = spec!.supports.dryRun
        ? [...item.argv, '--dry-run', '--json']
        : [...item.argv, '--json']
      const noEnvRes = await runCli(execArgs, { cwd: REPO_ROOT })
      expect(noEnvRes.exitCode, `${item.id} should exit 2 without --env`).toBe(EXIT_CODES.INVALID_ARGS)
      const errEnv = CliEnvelopeSchema.parse(JSON.parse(noEnvRes.stdout))
      expect(errEnv.ok).toBe(false)
      expect(errEnv.error?.code, `${item.id} should return MISSING_REQUIRED_ENV`).toBe('MISSING_REQUIRED_ENV')
    }
    expect(fetchCalls).toBe(0)
  })

  it('fixes MCP tool command paths (aisaas_env_check & aisaas_db_status) so they dispatch to registered project.* commands', async () => {
    const projectDir = makeTempDir('aisaas-p101-mcp-')
    writeFileSync(
      join(projectDir, 'aisaas.config.ts'),
      `export default { projectId: 'mcp-parity-demo' }\n`,
      'utf8',
    )

    const envCheckResp = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'aisaas_env_check', arguments: { dir: projectDir, env: 'local' } },
      },
      { cwd: projectDir, runCliFn: runCli },
    )
    const envCheckText = (envCheckResp?.result as { content: Array<{ text: string }> }).content[0]!.text
    const envCheckParsed = JSON.parse(envCheckText) as { command_id: string; error?: { code: string } }
    expect(envCheckParsed.error?.code).not.toBe('UNKNOWN_COMMAND')
    expect(envCheckParsed.command_id).toBe('project.env.check')

    const dbStatusResp = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'aisaas_db_status', arguments: { dir: projectDir, env: 'local' } },
      },
      { cwd: projectDir, runCliFn: runCli },
    )
    const dbStatusText = (dbStatusResp?.result as { content: Array<{ text: string }> }).content[0]!.text
    const dbStatusParsed = JSON.parse(dbStatusText) as { command_id: string; error?: { code: string } }
    expect(dbStatusParsed.error?.code).not.toBe('UNKNOWN_COMMAND')
    expect(dbStatusParsed.command_id).toBe('project.db.status')
  })

  it('verifies `aisaaskit` and `create-aisaaskit` entrypoints for --version, --help, option forwarding, and error exit codes', () => {
    const isolatedHome = makeTempDir('aisaas-p101-bin-home-')
    const workDir = makeTempDir('aisaas-p101-bin-work-')
    const env = {
      ...process.env,
      HOME: isolatedHome,
      AISAAS_HOME_DIR: isolatedHome,
      AISAAS_NO_UPDATE_CHECK: '1',
      AISAAS_NO_TELEMETRY: '1',
      AISAAS_AUTO_SYNC_TELEMETRY: '0',
    }

    // 1. aisaaskit --version --json
    const binVer = spawnSync(process.execPath, [AISAASKIT_BIN, '--version', '--json'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    })
    expect(binVer.status).toBe(EXIT_CODES.OK)
    const binVerData = JSON.parse(binVer.stdout).data as {
      cli_version: string
      cli_entry_path: string
      builtin_command_count: number
      capability_digest: string
    }
    expect(binVerData.cli_version).toBeTruthy()
    expect(binVerData.cli_entry_path).toContain('packages/aisaaskit/bin.js')
    expect(binVerData.builtin_command_count).toBeGreaterThanOrEqual(231)
    expect(binVerData.capability_digest).toMatch(/^[0-9a-f]{64}$/)

    // 2. aisaaskit --help
    const binHelp = spawnSync(process.execPath, [AISAASKIT_BIN, '--help'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    })
    expect(binHelp.status).toBe(EXIT_CODES.OK)
    expect(binHelp.stdout).toContain('aisaaskit')

    // 3. create-aisaaskit --version --json & --help
    const createVer = spawnSync(process.execPath, [CREATE_AISAASKIT_BIN, '--version', '--json'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    })
    expect(createVer.status).toBe(EXIT_CODES.OK)
    expect(JSON.parse(createVer.stdout).data.cli_version).toBe(binVerData.cli_version)

    const createHelp = spawnSync(process.execPath, [CREATE_AISAASKIT_BIN, '--help'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    })
    expect(createHelp.status).toBe(EXIT_CODES.OK)
    expect(createHelp.stdout).toContain('aisaaskit project init')

    // 4. create-aisaaskit forwards options (--minimal --dry-run --json) cleanly without writing to disk
    const createDry = spawnSync(
      process.execPath,
      [CREATE_AISAASKIT_BIN, 'demo-forwarded-site', '--minimal', '--dry-run', '--json'],
      { cwd: workDir, env, encoding: 'utf8' },
    )
    expect(createDry.status).toBe(EXIT_CODES.OK)
    const createDryEnv = CliEnvelopeSchema.parse(JSON.parse(createDry.stdout))
    expect(createDryEnv.command_id).toBe('project.init')
    expect(existsSync(join(workDir, 'demo-forwarded-site'))).toBe(false)

    // 5. create-aisaaskit returns non-zero exit code on invalid template
    const createBad = spawnSync(
      process.execPath,
      [CREATE_AISAASKIT_BIN, 'bad-site', '--template', 'nonexistent-tpl', '--json'],
      { cwd: workDir, env, encoding: 'utf8' },
    )
    expect(createBad.status).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(createBad.stdout).ok).toBe(false)

    // 6. create-aisaaskit invoked via a temp symlink (as npm create / npx .bin does) prints help and exits 0
    const symlinkDir = makeTempDir('aisaas-create-symlink-')
    const symlinkBin = join(symlinkDir, 'create-aisaaskit')
    symlinkSync(CREATE_AISAASKIT_BIN, symlinkBin)
    const symlinkHelp = spawnSync(process.execPath, [symlinkBin, '--help'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    })
    expect(symlinkHelp.status).toBe(EXIT_CODES.OK)
    expect(symlinkHelp.stdout.trim().length).toBeGreaterThan(0)
    expect(symlinkHelp.stdout).toContain('aisaaskit project init')
  })
})

describe('P1-02: Skill conflict preview, local edit protection & CLI capability digest parity', () => {
  it('protects local edits in isolated temp HOME across dry-run preview, default refusal, --skip-conflicting, and explicit --force', async () => {
    const isolatedHome = makeTempDir('aisaas-p102-home-')

    // 1. Initial install of two skills into isolated temp HOME
    const initial = await runCli(
      [
        'skill',
        'install',
        '--global',
        '--agent',
        'codex',
        '--home',
        isolatedHome,
        '--only',
        'aisaaskit-dev,aisaaskit-seo-geo',
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(initial.exitCode).toBe(EXIT_CODES.OK)
    const initialData = JSON.parse(initial.stdout).data as {
      cli_entry_path: string
      capability_digest: string
      builtin_command_count: number
      skill_source: string
      installed: Array<{ skill_id: string; file_digests: Record<string, string> }>
    }
    expect(initialData.cli_entry_path).toBeTruthy()
    expect(initialData.capability_digest).toMatch(/^[0-9a-f]{64}$/)
    expect(initialData.builtin_command_count).toBeGreaterThanOrEqual(231)
    expect(initialData.skill_source).toBe(resolve(REPO_ROOT, 'skills'))
    expect(initialData.installed.every((i) => Boolean(i.file_digests['SKILL.md']))).toBe(true)

    // 2. Customize aisaaskit-dev locally & remove aisaaskit-seo-geo to simulate drift + clean update
    const devSkillMd = join(isolatedHome, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md')
    const customContent = `${readFileSync(devSkillMd, 'utf8')}\n<!-- custom user instruction -->\n`
    writeFileSync(devSkillMd, customContent, 'utf8')
    rmSync(join(isolatedHome, '.codex', 'skills', 'aisaaskit-seo-geo'), { recursive: true, force: true })

    // 3. Dry-run previews conflict with diff summary and zero writes
    const preview = await runCli(
      [
        'skill',
        'install',
        '--global',
        '--agent',
        'codex',
        '--home',
        isolatedHome,
        '--only',
        'aisaaskit-dev,aisaaskit-seo-geo',
        '--dry-run',
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(preview.exitCode).toBe(EXIT_CODES.OK)
    const previewEnv = CliEnvelopeSchema.parse(JSON.parse(preview.stdout))
    expect(previewEnv.verdict).toBe('inconclusive')
    expect(previewEnv.can_proceed).toBe(false)
    const previewData = previewEnv.data as {
      skipped_conflicts_count: number
      skipped_conflicts: Array<{ skill_id: string; diff_summary: string }>
      conflict_diffs: Array<{ skill_id: string; summary: string; source_sha256: string; target_sha256: string }>
      installed_count: number
    }
    expect(previewData.skipped_conflicts_count).toBe(1)
    expect(previewData.skipped_conflicts[0]?.skill_id).toBe('aisaaskit-dev')
    expect(previewData.skipped_conflicts[0]?.diff_summary).toContain('modified')
    expect(previewData.conflict_diffs[0]?.source_sha256).not.toBe(
      previewData.conflict_diffs[0]?.target_sha256,
    )
    expect(previewData.installed_count).toBe(1) // seo-geo would be installed
    expect(existsSync(join(isolatedHome, '.codex', 'skills', 'aisaaskit-seo-geo'))).toBe(false)
    expect(readFileSync(devSkillMd, 'utf8')).toBe(customContent)

    // 4. Default apply without --force refuses to overwrite (exit 9) and keeps custom edit intact
    const blocked = await runCli(
      [
        'skill',
        'install',
        '--global',
        '--agent',
        'codex',
        '--home',
        isolatedHome,
        '--only',
        'aisaaskit-dev,aisaaskit-seo-geo',
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(blocked.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(readFileSync(devSkillMd, 'utf8')).toBe(customContent)

    // 5. --skip-conflicting installs clean skill (seo-geo) while preserving customized aisaaskit-dev
    const skipRes = await runCli(
      [
        'skill',
        'install',
        '--global',
        '--agent',
        'codex',
        '--home',
        isolatedHome,
        '--only',
        'aisaaskit-dev,aisaaskit-seo-geo',
        '--skip-conflicting',
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(skipRes.exitCode).toBe(EXIT_CODES.OK)
    const skipData = JSON.parse(skipRes.stdout).data as {
      installed_count: number
      skipped_conflicts_count: number
    }
    expect(skipData.installed_count).toBe(1)
    expect(skipData.skipped_conflicts_count).toBe(1)
    expect(existsSync(join(isolatedHome, '.codex', 'skills', 'aisaaskit-seo-geo', 'SKILL.md'))).toBe(true)
    expect(readFileSync(devSkillMd, 'utf8')).toBe(customContent)

    // 6. Explicit --force overwrites the customized file as requested
    const forceRes = await runCli(
      [
        'skill',
        'install',
        '--global',
        '--agent',
        'codex',
        '--home',
        isolatedHome,
        '--only',
        'aisaaskit-dev',
        '--force',
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(forceRes.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(devSkillMd, 'utf8')).not.toContain('<!-- custom user instruction -->')
  })

  it('exposes capability digest & command-count divergence (e.g. 230 vs 231 commands at same cli_version)', () => {
    const { registry: fullRegistry } = createCliRuntime({ cwd: REPO_ROOT })
    const fullSummary = fullRegistry.getCapabilitySummary('/repo/packages/aisaaskit/bin.js')

    // Build a simulated stale global registry missing 1 command (e.g. growth.openseo.init: 230 vs 231)
    const staleRegistry = new CommandRegistry()
    for (const cmd of fullRegistry.listAll()) {
      if (cmd.spec.id === 'growth.openseo.init') continue
      staleRegistry.register(cmd.spec, cmd.handler, { service: cmd.service, owner: cmd.owner })
    }
    const staleSummary = staleRegistry.getCapabilitySummary('/usr/local/bin/aisaaskit')

    expect(fullSummary.cli_version).toBe(staleSummary.cli_version)
    expect(fullSummary.builtin_command_count).toBe(241)
    expect(staleSummary.builtin_command_count).toBe(240)
    expect(fullSummary.builtin_command_count - staleSummary.builtin_command_count).toBe(1)
    expect(fullSummary.capability_digest).not.toBe(staleSummary.capability_digest)
    expect(fullSummary.cli_entry_path).not.toBe(staleSummary.cli_entry_path)
  })
})

describe('P1-05 & P2-04: Meta next observability completeness, dedup, root-cause attribution & single-variable eval', () => {
  it('separates configured/connected, deduplicates failed+stale task, and never emits blind global sync on 4x503', async () => {
    const srv = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 503
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: 'down' }))
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        `http://127.0.0.1:${port}`,
        '--token',
        'tok-down',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      expect(data.configured).toBe(true)
      expect(data.connected).toBe(false)
      expect(data.mode).toBe('console_unreachable')
      expect(data.proposals.some((p) => p.id === 'restore_console_observability')).toBe(true)
      expect(data.proposals.some((p) => p.command.includes('skill install --global'))).toBe(false)
    } finally {
      srv.close()
    }
  })

  it('classifies single-variable platform experiments accurately across all 4 verdicts', () => {
    const base: PlatformEvalSnapshot = {
      suite_id: 's1',
      case_ids: ['a', 'b', 'c'],
      cost_basis: 'usd_v1',
      changed_variables: [],
      first_pass_success: { passed: 2, total: 3 },
      false_completion_count: 0,
      cross_env_write_count: 0,
    }
    expect(
      evaluatePlatformEvolutionExperiment(base, {
        ...base,
        changed_variables: ['skill:x'],
        first_pass_success: { passed: 3, total: 3 },
      }).classification,
    ).toBe('improved')
    expect(
      evaluatePlatformEvolutionExperiment(base, {
        ...base,
        changed_variables: ['skill:x'],
        first_pass_success: { passed: 2, total: 3 },
      }).classification,
    ).toBe('flat')
    expect(
      evaluatePlatformEvolutionExperiment(base, {
        ...base,
        changed_variables: ['skill:x'],
        first_pass_success: { passed: 1, total: 3 },
      }).classification,
    ).toBe('regressed')
    expect(
      evaluatePlatformEvolutionExperiment(base, {
        ...base,
        changed_variables: [],
        first_pass_success: { passed: 3, total: 3 },
      }).classification,
    ).toBe('insufficient_evidence')
  })
})

describe('P2-01: Product demand discovery verdict separation across all 4 required scenarios', () => {
  it('Scenario 1 (missing search data): emits research_status=incomplete, opportunity_verdict=watch, verdict=inconclusive, and NO blind project init', async () => {
    const fakeHome = makeTempDir('aisaas-p201-missing-')
    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = fakeHome

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
        return new Response(
          JSON.stringify(['seed', ['obscure tool online', 'obscure tool free', 'obscure tool checker']]),
          { status: 200 },
        )
      }
      if (u.includes('rdap.')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response('Service Unavailable', { status: 503 })
    })

    try {
      const res = await runCli([
        'discover',
        'brief',
        '--seed',
        'obscure niche calculator',
        '--site-type',
        'tool',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
      expect(env.verdict).toBe('inconclusive')
      expect(env.verdict).not.toBe('passed')
      expect(env.can_proceed).toBe(false)

      const data = env.data as {
        research_status: string
        opportunity_verdict: string
        evidence_strength: string
        missing_evidence: string[]
        next_action: { kind: string; summary: string }
        next_init_command: string
        validation_profile: { verified_payment_or_reuse_evidence: boolean; unknowns: string[]; stop_condition: string }
      }
      expect(data.research_status).toBe('incomplete')
      expect(data.opportunity_verdict).toBe('watch')
      expect(data.evidence_strength).toBe('insufficient')
      expect(data.missing_evidence).toContain('live_serp_results')
      expect(data.next_action.kind).toBe('gather_evidence')
      expect(data.next_init_command).not.toContain('aisaaskit project init')
      expect(data.validation_profile.verified_payment_or_reuse_evidence).toBe(false)
      expect(data.validation_profile.stop_condition).toBeTruthy()
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('Scenario 2 (high traffic with strong free alternatives): emits opportunity_verdict=stop, verdict=failed, lists alternatives & stop condition, and NO project init', () => {
    const serpResults = [
      { position: 1, domain: 'search.google.com', url: 'https://search.google.com/test/rich-results' },
      { position: 2, domain: 'validator.schema.org', url: 'https://validator.schema.org/' },
      { position: 3, domain: 'canva.com', url: 'https://canva.com/tools/' },
    ]
    const commercialViability = evaluateCommercialKillGates({
      seed: 'schema markup generator',
      siteType: 'tool',
      serpResults,
      serpDegraded: false,
      serpWeaknessScore: 25,
      keywordMetrics: { search_volume: 12000, keyword_difficulty: 62, cpc_usd: 18 },
      painSignals: [{ title: 'Schema markup generator tool', signal_kind: 'user_pain' }],
      suggestionsCount: 14,
      availableDomainsCount: 3,
      trademarkClean: true,
      opportunityScore: 42,
    })

    const decision = evaluateProductDemandDecision({
      seed: 'schema markup generator',
      siteType: 'tool',
      recommendedSlug: 'schema-markup-generator',
      templateName: 'tool-first',
      bestDomain: 'schemagenkit.com',
      opportunityScore: 42,
      recommendation: 'watch',
      commercialViability,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 25,
      suggestionsCount: 14,
      painSignals: [{ title: 'Schema markup generator tool', signal_kind: 'user_pain' }],
      keywordMetrics: { search_volume: 12000, keyword_difficulty: 62, cpc_usd: 18 },
      availableDomainsCount: 3,
    })

    expect(decision.research_status).toBe('completed')
    expect(decision.opportunity_verdict).toBe('stop')
    expect(decision.envelope_verdict).toBe('failed')
    expect(decision.evidence_strength).toBe('strong')
    expect(decision.next_action.kind).toBe('stop')
    expect(decision.next_action.command).toBeNull()
    expect(decision.validation_profile.alternatives.join(' ')).toContain('validator.schema.org')
    expect(decision.validation_profile.willingness_to_pay_friction.length).toBeGreaterThanOrEqual(2)
    expect(decision.validation_profile.stop_condition).toContain('free incumbents')
  })

  it('Scenario 3 (low search volume with clear recurring procurement): emits opportunity_verdict=validate_first with concrete buyer/frequency/validation/stop fields and NO blind init', () => {
    const painSignals = [
      { title: 'Monthly vendor invoice reconciliation fails on multi-currency CSV exports', signal_kind: 'user_pain' as const },
      { title: 'Looking for recurring bookkeeping invoice reconciliation tool for accounting agency', signal_kind: 'user_pain' as const },
      { title: 'Weekly AP compliance reconciliation workflow takes 4 hours manually', signal_kind: 'user_pain' as const },
    ]
    const serpResults = [
      { position: 1, domain: 'reddit.com', url: 'https://reddit.com/r/accounting/1' },
      { position: 2, domain: 'indieops.io', url: 'https://indieops.io/reconcile' },
    ]
    const commercialViability = evaluateCommercialKillGates({
      seed: 'monthly vendor invoice reconciliation',
      siteType: 'ai_tool',
      serpResults,
      serpDegraded: false,
      serpWeaknessScore: 72,
      keywordMetrics: { search_volume: 120, keyword_difficulty: 12, cpc_usd: 6.5 },
      painSignals,
      suggestionsCount: 6,
      availableDomainsCount: 4,
      trademarkClean: true,
      opportunityScore: 68,
    })

    const decision = evaluateProductDemandDecision({
      seed: 'monthly vendor invoice reconciliation',
      siteType: 'ai_tool',
      recommendedSlug: 'monthly-vendor-invoice-reconciliation',
      templateName: 'tool-first',
      bestDomain: 'vendorreconcile.com',
      opportunityScore: 68,
      recommendation: 'go_verify_openseo',
      commercialViability,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 72,
      suggestionsCount: 6,
      painSignals,
      keywordMetrics: { search_volume: 120, keyword_difficulty: 12, cpc_usd: 6.5 },
      availableDomainsCount: 4,
    })

    expect(decision.research_status).toBe('completed')
    expect(decision.opportunity_verdict).toBe('validate_first')
    expect(decision.envelope_verdict).toBe('inconclusive')
    expect(decision.next_action.kind).toBe('validate_demand')
    expect(decision.next_action.command).toBeNull()
    expect(decision.validation_profile.buyer_persona).toContain('B2B')
    expect(decision.validation_profile.trigger_frequency).toBe('recurring')
    expect(decision.validation_profile.lowest_cost_validation).toContain('5')
    expect(decision.validation_profile.stop_condition).toContain('14 days')
    expect(decision.validation_profile.verified_payment_or_reuse_evidence).toBe(false)
  })

  it('Scenario 4 (high overlap with existing site): emits opportunity_verdict=merge_into_existing, verdict=failed, merge_target, and NO standalone project init', () => {
    const commercialViability = evaluateCommercialKillGates({
      seed: 'nutrition facts label generator',
      siteType: 'tool',
      serpResults: [{ position: 1, domain: 'reddit.com', url: 'https://reddit.com/r/cpg/1' }],
      serpDegraded: false,
      serpWeaknessScore: 78,
      keywordMetrics: { search_volume: 4200, keyword_difficulty: 18, cpc_usd: 4.0 },
      painSignals: [{ title: 'Nutrition facts label generator for CPG', signal_kind: 'user_pain' }],
      suggestionsCount: 12,
      availableDomainsCount: 4,
      trademarkClean: true,
      softConflicts: [
        {
          site: 'dtcshield',
          source: 'wiki_site',
          match_type: 'semantic_keyword',
          overlap_score: 0.80,
          matched_terms: ['facts', 'label', 'generator'],
          shared_tokens: ['facts', 'label', 'generator'],
          source_ref: 'site/dtcshield',
          reason: 'Wiki site/dtcshield already covers supplement/nutrition facts labels',
        },
      ],
      opportunityScore: 82,
    })

    const decision = evaluateProductDemandDecision({
      seed: 'nutrition facts label generator',
      siteType: 'tool',
      recommendedSlug: 'nutrition-facts-label-generator',
      templateName: 'tool-first',
      bestDomain: 'nutritionlabelkit.com',
      opportunityScore: 82,
      recommendation: 'caution_conflict',
      commercialViability,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 78,
      suggestionsCount: 12,
      painSignals: [{ title: 'Nutrition facts label generator for CPG', signal_kind: 'user_pain' }],
      keywordMetrics: { search_volume: 4200, keyword_difficulty: 18, cpc_usd: 4.0 },
      availableDomainsCount: 4,
    })

    expect(decision.research_status).toBe('completed')
    expect(decision.opportunity_verdict).toBe('merge_into_existing')
    expect(decision.envelope_verdict).toBe('failed')
    expect(decision.next_action.kind).toBe('merge_into_existing')
    expect(decision.next_action.merge_target).toBe('dtcshield')
    expect(decision.next_action.command).toBeNull()
  })

  it('Positive control (verified clean opportunity): emits opportunity_verdict=proceed, verdict=passed, and concrete project init command', () => {
    const commercialViability = evaluateCommercialKillGates({
      seed: 'batch invoice reconciliation helper',
      siteType: 'ai_tool',
      serpResults: [
        { position: 1, domain: 'reddit.com', url: 'https://reddit.com/r/accounting/1' },
        { position: 2, domain: 'medium.com', url: 'https://medium.com/finance/2' },
      ],
      serpDegraded: false,
      serpWeaknessScore: 76,
      keywordMetrics: { search_volume: 2400, keyword_difficulty: 16, cpc_usd: 5.5 },
      painSignals: [
        { title: 'Weekly batch invoice reconciliation tool needed', signal_kind: 'user_pain' },
        { title: 'Automate monthly invoice reconciliation across CSV exports', signal_kind: 'user_pain' },
        { title: 'Best batch invoice reconciliation helper for bookkeepers', signal_kind: 'user_pain' },
      ],
      suggestionsCount: 12,
      availableDomainsCount: 4,
      trademarkClean: true,
      opportunityScore: 84,
    })

    const decision = evaluateProductDemandDecision({
      seed: 'batch invoice reconciliation helper',
      siteType: 'ai_tool',
      recommendedSlug: 'batch-invoice-reconciliation-helper',
      templateName: 'tool-first',
      bestDomain: 'batchinvoicekit.com',
      opportunityScore: 84,
      recommendation: 'go_verify_openseo',
      commercialViability,
      trademarkClean: true,
      portfolioConflicts: [],
      serpDegraded: false,
      serpWeaknessScore: 76,
      suggestionsCount: 12,
      painSignals: [
        { title: 'Weekly batch invoice reconciliation tool needed', signal_kind: 'user_pain' },
      ],
      keywordMetrics: { search_volume: 2400, keyword_difficulty: 16, cpc_usd: 5.5 },
      availableDomainsCount: 4,
    })

    expect(decision.research_status).toBe('completed')
    expect(decision.opportunity_verdict).toBe('proceed')
    expect(decision.envelope_verdict).toBe('passed')
    expect(decision.evidence_strength).toBe('strong')
    expect(decision.next_action.kind).toBe('proceed_init')
    expect(decision.next_action.command).toContain('aisaaskit project init batch-invoice-reconciliation-helper')
  })
})
