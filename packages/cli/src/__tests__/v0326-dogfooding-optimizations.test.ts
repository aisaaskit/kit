import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseYaml } from '../core/yaml.js'
import { runCli } from '../index.js'
import { renderAgentChatTsxSource } from '../services/project/agent-chat-react.js'
import {
  CREDITS_LEDGER_SQL_SCHEMA_CANONICAL,
  EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL,
  WORKSPACE_FS_SQL_SCHEMA_CANONICAL,
} from '../services/project/capabilities/index.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

const tempDirs: string[] = []

function makeTempProject(prefix: string, existingMigrations: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, '.aisaas'), { recursive: true })
  mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
  mkdirSync(join(dir, 'server'), { recursive: true })
  mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })

  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default {\n  projectId: 'dogfood-demo',\n  capabilities: ['analytics', 'seo'],\n}\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, '.aisaas', 'profile.yaml'),
    `project_id: dogfood-demo\ntemplate: tool-first\ncapabilities:\n  - analytics\n  - seo\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'server', 'index.ts'),
    `import { Hono } from 'hono'\nexport const app = new Hono()\nexport default app\n`,
    'utf8',
  )
  for (const mig of existingMigrations) {
    writeFileSync(join(dir, 'database', 'migrations', mig), `-- ${mig}\nSELECT 1;\n`, 'utf8')
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.26 dogfooding CLI optimizations', () => {
  it('project add credits supports --dry-run, scaffolds next-numbered migration + server/credits.ts, and is idempotent', async () => {
    const appDir = makeTempProject('aisaas-credits-', [
      '0001_init.sql',
      '0002_accounts.sql',
      '0005_custom.sql',
    ])

    // 1. Dry-run previews 0006_kit_credits_ledger.sql + server/credits.ts without touching disk
    const dryRes = await runCli(['project', 'add', 'credits', '--dir', appDir, '--dry-run', '--json'], {
      cwd: appDir,
    })
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = dryRes.result.envelope.data as {
      capability: string
      dry_run: boolean
      state: string
      migration_file: string | null
      files_written: string[]
    }
    expect(dryData.capability).toBe('credits')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.state).toBe('planned')
    expect(dryData.migration_file).toBe('database/migrations/0006_kit_credits_ledger.sql')
    expect(dryData.files_written).toEqual(
      expect.arrayContaining([
        'database/migrations/0006_kit_credits_ledger.sql',
        'server/credits.ts',
        'aisaas.config.ts',
        '.aisaas/profile.yaml',
      ]),
    )
    expect(existsSync(join(appDir, 'database', 'migrations', '0006_kit_credits_ledger.sql'))).toBe(false)
    expect(existsSync(join(appDir, 'server', 'credits.ts'))).toBe(false)

    // 2. Real execution writes canonical credits SQL + server/credits.ts + updates manifests
    const addRes = await runCli(['project', 'add', 'credits', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = addRes.result.envelope.data as {
      state: string
      already_enabled: boolean
      migration_file: string | null
      files_written: string[]
      capabilities: string[]
    }
    // Scaffolds SQL + server/credits.ts, but custom minimal server lacks server/commerce.ts & enabled -> honestly reports 'declared' and leaves server/index.ts untouched
    expect(addData.state).toBe('declared')
    expect(addData.already_enabled).toBe(false)
    expect(addData.migration_file).toBe('database/migrations/0006_kit_credits_ledger.sql')
    expect(addData.capabilities).toContain('credits')
    expect(readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')).not.toContain("app.get('/api/credits'")
    expect(readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')).not.toContain('./commerce')

    const sql = readFileSync(
      join(appDir, 'database', 'migrations', '0006_kit_credits_ledger.sql'),
      'utf8',
    )
    expect(sql).toBe(CREDITS_LEDGER_SQL_SCHEMA_CANONICAL)
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS aisaas_credit_grants')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS aisaas_credit_reservations')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS aisaas_credit_ledger')

    const creditsTs = readFileSync(join(appDir, 'server', 'credits.ts'), 'utf8')
    expect(creditsTs).toContain("from '@aisaaskit/kit/credits'")
    expect(creditsTs).toContain('createSqlCreditsLedgerStore')
    expect(creditsTs).toContain('createCreditsLedger')
    expect(creditsTs).toContain('createCommerceCreditsHooks')
    expect(creditsTs).toContain('export async function getAccountCreditSummary')

    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toContain("'credits'")
    const creditsProfile = parseYaml(readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8'))
    expect(creditsProfile.capabilities).toContain('credits')

    // 3. Second run is 100% idempotent and preserves customized server/credits.ts
    writeFileSync(join(appDir, 'server', 'credits.ts'), `${creditsTs}\n// custom-marker\n`, 'utf8')
    const secondRes = await runCli(['project', 'add', 'credits', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
    const secondData = secondRes.result.envelope.data as {
      already_enabled: boolean
      migration_file: string | null
      files_written: string[]
      already_scaffolded_files?: string[]
    }
    expect(secondData.already_enabled).toBe(true)
    expect(secondData.migration_file).toBeNull()
    expect(secondData.files_written).toEqual([])
    expect(secondData.already_scaffolded_files).toEqual(['server/credits.ts'])
    expect(readFileSync(join(appDir, 'server', 'credits.ts'), 'utf8')).toContain('// custom-marker')
  })

  it('project add email supports --dry-run, scaffolds next-numbered migration + server/email.ts, and is idempotent', async () => {
    const appDir = makeTempProject('aisaas-email-', [
      '0001_init.sql',
      '0006_kit_credits_ledger.sql',
    ])

    // 1. Dry-run previews 0007_kit_email.sql + server/email.ts without writing
    const dryRes = await runCli(['project', 'add', 'email', '--dir', appDir, '--dry-run', '--json'], {
      cwd: appDir,
    })
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = dryRes.result.envelope.data as {
      capability: string
      dry_run: boolean
      state: string
      migration_file: string | null
      files_written: string[]
    }
    expect(dryData.capability).toBe('email')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.state).toBe('planned')
    expect(dryData.migration_file).toBe('database/migrations/0007_kit_email.sql')
    expect(dryData.files_written).toEqual(
      expect.arrayContaining([
        'database/migrations/0007_kit_email.sql',
        'server/email.ts',
        'aisaas.config.ts',
        '.aisaas/profile.yaml',
      ]),
    )
    expect(existsSync(join(appDir, 'database', 'migrations', '0007_kit_email.sql'))).toBe(false)
    expect(existsSync(join(appDir, 'server', 'email.ts'))).toBe(false)

    // 2. Real execution writes canonical email SQL + server/email.ts + updates manifests
    const addRes = await runCli(['project', 'add', 'email', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = addRes.result.envelope.data as {
      state: string
      already_enabled: boolean
      migration_file: string | null
      routes_scaffolded: string[]
      capabilities: string[]
    }
    expect(addData.state).toBe('installed')
    expect(addData.already_enabled).toBe(false)
    expect(addData.migration_file).toBe('database/migrations/0007_kit_email.sql')
    expect(addData.routes_scaffolded).toEqual(['/api/email/subscribe', '/api/email/unsubscribe'])
    expect(addData.capabilities).toContain('email')

    const sql = readFileSync(
      join(appDir, 'database', 'migrations', '0007_kit_email.sql'),
      'utf8',
    )
    expect(sql).toBe(EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL)
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS email_subscribers')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS email_sends')

    const emailTs = readFileSync(join(appDir, 'server', 'email.ts'), 'utf8')
    expect(emailTs).toContain("from '@aisaaskit/kit/email'")
    expect(emailTs).toContain('createEmailCaptureHandler')
    expect(emailTs).toContain('createEmailSender')
    expect(emailTs).toContain('runLifecycleDripBatch')
    expect(emailTs).toContain('export function registerEmailRoutes')
    expect(emailTs).toContain('/api/email/subscribe')
    expect(emailTs).toContain('/api/email/unsubscribe')

    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toContain("'email'")
    const emailProfile = parseYaml(readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8'))
    expect(emailProfile.capabilities).toContain('email')

    // 3. Second run is idempotent
    const secondRes = await runCli(['project', 'add', 'email', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
    const secondData = secondRes.result.envelope.data as {
      already_enabled: boolean
      migration_file: string | null
      files_written: string[]
    }
    expect(secondData.already_enabled).toBe(true)
    expect(secondData.migration_file).toBeNull()
    expect(secondData.files_written).toEqual([])
  })

  it('AgentChat.tsx Send button is not disabled on empty input and shows accessible role="alert" validation; project add agent scaffolds workspace_fs migration idempotently', async () => {
    const tsx = renderAgentChatTsxSource()
    expect(tsx).not.toContain('disabled={!input.trim()}')
    expect(tsx).toMatch(/<button\s+type="submit"\s+className=/)
    expect(tsx).toContain('Please enter a message before sending.')
    expect(tsx).toContain('role="alert"')
    expect(tsx).toContain('textareaRef.current?.focus()')

    const appDir = makeTempProject('aisaas-agent-wsfs-', ['0001_init.sql', '0002_accounts.sql'])
    const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = addRes.result.envelope.data as { files_written: string[] }
    expect(addData.files_written).toContain('database/migrations/0003_workspace_fs.sql')

    const wsSql = readFileSync(
      join(appDir, 'database', 'migrations', '0003_workspace_fs.sql'),
      'utf8',
    )
    expect(wsSql).toBe(WORKSPACE_FS_SQL_SCHEMA_CANONICAL)
    expect(wsSql).toContain('CREATE TABLE IF NOT EXISTS agent_workspace_files')

    // Idempotent 2nd run does not create a duplicate migration
    const secondRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
    const secondData = secondRes.result.envelope.data as { files_written: string[] }
    expect(secondData.files_written).toEqual([])

    // Also skips creation if aisaas_workspace_files already exists in an existing migration
    const appDirLegacy = makeTempProject('aisaas-agent-wsfs-existing-', [])
    writeFileSync(
      join(appDirLegacy, 'database', 'migrations', '0001_existing.sql'),
      'CREATE TABLE IF NOT EXISTS aisaas_workspace_files (id TEXT PRIMARY KEY);\n',
      'utf8',
    )
    const legacyRes = await runCli(['project', 'add', 'agent', '--dir', appDirLegacy, '--json'], {
      cwd: appDirLegacy,
    })
    expect(legacyRes.exitCode).toBe(EXIT_CODES.OK)
    const legacyData = legacyRes.result.envelope.data as { files_written: string[] }
    expect(legacyData.files_written.some((f) => f.includes('workspace_fs'))).toBe(false)
  })

  it('rejects removed qa seo-audit / qa sdk-audit aliases under v0.5.0 zero-compatibility and runs canonical project qa seo & doctor --scope contract', async () => {
    for (const retiredArgv of [
      ['qa', 'seo-audit', '--json'],
      ['project', 'qa', 'seo-audit', '--json'],
    ]) {
      const res = await runCli(retiredArgv, { cwd: REPO_ROOT })
      expect(res.exitCode, retiredArgv.join(' ')).toBe(EXIT_CODES.INVALID_ARGS)
      expect(res.result.envelope.error?.code, retiredArgv.join(' ')).toBe('UNKNOWN_COMMAND')
      expect(res.result.envelope.error?.hint, retiredArgv.join(' ')).toContain('aisaaskit project qa seo')
    }

    for (const retiredArgv of [
      ['qa', 'sdk-audit', '--json'],
      ['project', 'qa', 'sdk-audit', '--json'],
    ]) {
      const res = await runCli(retiredArgv, { cwd: REPO_ROOT })
      expect(res.exitCode, retiredArgv.join(' ')).toBe(EXIT_CODES.INVALID_ARGS)
      expect(res.result.envelope.error?.code, retiredArgv.join(' ')).toBe('UNKNOWN_COMMAND')
    }

    const seoRes = await runCli(
      ['project', 'qa', 'seo', '--dir', join(REPO_ROOT, 'templates', 'tool-first'), '--json'],
      { cwd: REPO_ROOT },
    )
    expect(seoRes.result.envelope.command_id).toBe('project.qa.seo')
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)

    const sdkRes = await runCli(['doctor', '--scope', 'contract', '--json'], { cwd: REPO_ROOT })
    expect(sdkRes.result.envelope.command_id).toBe('base.doctor')
    expect((sdkRes.result.envelope.data as { scope?: string })?.scope).toBe('contract')
  })
})
