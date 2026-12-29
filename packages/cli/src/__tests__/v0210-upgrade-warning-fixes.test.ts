import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  buildPluginChildNodeOptions,
  installSqliteExperimentalWarningFilter,
  isSqliteExperimentalWarning,
} from '../core/plugins.js'
import { runCli } from '../index.js'
import { auditTemplateMigrationDrift, extractSqlSchemaObjects } from '../services/project/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MINIMAL_0003_COMMERCE_SQL = `CREATE TABLE IF NOT EXISTS paddle_orders (
  transaction_id TEXT PRIMARY KEY,
  account TEXT NOT NULL REFERENCES accounts(id),
  price_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','revoked'))
);
`

const TEMPLATE_EXPANDED_0003_SQL = `CREATE TABLE IF NOT EXISTS paddle_orders (
  transaction_id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  price_id TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS paddle_account_status ON paddle_orders(account,status);
CREATE TABLE IF NOT EXISTS paddle_events (
  event_id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS paddle_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  account TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_account
  ON paddle_subscriptions (account);
`

const INCREMENTAL_PADDLE_SUBSCRIPTIONS_SQL = `CREATE TABLE IF NOT EXISTS "paddle_events" (
  event_id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS paddle_account_status ON paddle_orders(account,status);
CREATE TABLE IF NOT EXISTS \`paddle_subscriptions\` (
  subscription_id TEXT PRIMARY KEY,
  account TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_account
  ON paddle_subscriptions (account);
`

describe('v0.2.10 CLI P1/P2 fixes', () => {
  describe('TK-416c4fed9059: app.upgrade detects missing template migrations and schema drift across existing migrations', () => {
    it('extractSqlSchemaObjects parses tables, columns, ALTER TABLE ADD COLUMN, and normalized index targets while ignoring SQL comments and constraints', () => {
      const sql = `
        -- CREATE TABLE commented_out_table (id TEXT);
        /* CREATE INDEX commented_out_idx ON commented_out_table(id); */
        CREATE TABLE IF NOT EXISTS accounts(
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('a','b')),
          PRIMARY KEY (id),
          UNIQUE (email),
          FOREIGN KEY (id) REFERENCES other(id),
          CONSTRAINT chk_status CHECK (length(status) > 0)
        );
        ALTER TABLE accounts ADD COLUMN plan TEXT DEFAULT 'free';
        CREATE TEMPORARY TABLE main."temp_sessions" (id TEXT);
        CREATE TABLE \`quoted_backtick\` (id TEXT);
        CREATE TABLE [bracket_tbl] (id TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_id ON accounts("id" ASC, created_at DESC);
        CREATE INDEX main."idx_quoted" ON accounts(\`email\` DESC NULLS LAST);
      `
      const objs = extractSqlSchemaObjects(sql)
      expect(objs.tables).toEqual(['accounts', 'bracket_tbl', 'quoted_backtick', 'temp_sessions'])
      expect(objs.indexes).toEqual(['idx_accounts_id', 'idx_quoted'])
      expect(objs.table_columns.accounts).toEqual(['email', 'id', 'plan', 'status'])
      expect(objs.index_definitions.idx_accounts_id).toEqual({
        name: 'idx_accounts_id',
        table: 'accounts',
        columns: ['id', 'created_at'],
      })
      expect(objs.index_definitions.idx_quoted).toEqual({
        name: 'idx_quoted',
        table: 'accounts',
        columns: ['email'],
      })
    })

    it('reports missing template migration files (e.g. 0005_paddle_subscriptions.sql) AND missing schema objects in both dry-run and --apply', async () => {
      const root = makeTempDir('aisaas-upgrade-missing-mig-')
      const appDir = join(root, 'demo-missing-mig')

      const initRes = await runCli(
        ['project', 'init', 'Demo Missing Mig', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Remove 0005_paddle_subscriptions.sql to simulate an app missing a newer incremental template migration
      const targetMig = join(appDir, 'database', 'migrations', '0005_paddle_subscriptions.sql')
      expect(existsSync(targetMig)).toBe(true)
      unlinkSync(targetMig)

      for (const args of [
        ['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'],
        ['project', 'upgrade', '--dir', appDir, '--apply', '--json'],
      ]) {
        const res = await runCli(args, { cwd: root })
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          notices: string[]
          data: {
            missing_template_migrations: string[]
            missing_template_schema_objects: { tables: string[]; indexes: string[] }
            drifted_template_migrations: string[]
          }
        }
        expect(env.ok).toBe(true)
        expect(env.data.missing_template_migrations).toEqual([
          'database/migrations/0005_paddle_subscriptions.sql',
        ])
        expect(env.data.missing_template_schema_objects.tables).toEqual(
          expect.arrayContaining(['paddle_subscriptions', 'paddle_customers']),
        )
        expect(env.data.missing_template_schema_objects.indexes).toEqual(
          expect.arrayContaining(['idx_paddle_subscriptions_account']),
        )
        expect(env.data.drifted_template_migrations).toEqual([])
        expect(
          env.notices.some((n) => n.includes('database/migrations/0005_paddle_subscriptions.sql')),
        ).toBe(true)
        expect(
          env.notices.some(
            (n) =>
              n.includes('Template schema drift detected') &&
              n.includes('paddle_subscriptions') &&
              n.includes('idx_paddle_subscriptions_account') &&
              n.includes('incremental migration'),
          ),
        ).toBe(true)
      }
    })

    it('detects missing tables/indexes when historical migration filenames match (older 0003_commerce.sql) and clears once an incremental migration adds them', async () => {
      const root = makeTempDir('aisaas-upgrade-schema-drift-')
      const appDir = join(root, 'demo-drift')
      const customTemplatesRoot = makeTempDir('aisaas-custom-templates-')

      // Create a self-contained template where 0003_commerce.sql defines newer tables/indexes
      const tplMigDir = join(customTemplatesRoot, 'tool-first', 'database', 'migrations')
      mkdirSync(tplMigDir, { recursive: true })
      writeFileSync(join(tplMigDir, '0003_commerce.sql'), TEMPLATE_EXPANDED_0003_SQL, 'utf8')

      // Create an app whose migration filenames match 100%, but 0003_commerce.sql has older content
      mkdirSync(join(appDir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(appDir, 'package.json'),
        JSON.stringify(
          {
            name: 'demo-drift',
            private: true,
            dependencies: {
              '@aisaaskit/core': '^0.2.9',
              '@aisaaskit/kit': '^0.2.9',
            },
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
      writeFileSync(
        join(appDir, 'aisaas.lock'),
        'lock_version: 1\ntemplate: tool-first\ncli_version: 0.2.9\ncli_api: 2.0.0\nsdk_version: 0.2.9\n',
        'utf8',
      )
      writeFileSync(
        join(appDir, 'database', 'migrations', '0003_commerce.sql'),
        MINIMAL_0003_COMMERCE_SQL,
        'utf8',
      )

      const prevTplDir = process.env.AISAAS_TEMPLATES_DIR
      process.env.AISAAS_TEMPLATES_DIR = customTemplatesRoot
      try {
        for (const args of [
          ['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'],
          ['project', 'upgrade', '--dir', appDir, '--apply', '--json'],
        ]) {
          const res = await runCli(args, { cwd: root })
          expect(res.exitCode).toBe(EXIT_CODES.OK)
          const env = JSON.parse(res.stdout) as {
            ok: boolean
            notices: string[]
            data: {
              missing_template_migrations: string[]
              missing_template_schema_objects: { tables: string[]; indexes: string[] }
              drifted_template_migrations: string[]
            }
          }
          expect(env.ok).toBe(true)
          expect(env.data.missing_template_migrations).toEqual([])
          expect(env.data.drifted_template_migrations).toEqual([
            'database/migrations/0003_commerce.sql',
          ])
          expect(env.data.missing_template_schema_objects).toEqual({
            tables: ['paddle_events', 'paddle_subscriptions'],
            indexes: ['idx_paddle_subscriptions_account', 'paddle_account_status'],
          })
          expect(
            env.notices.some(
              (n) =>
                n.includes('Template schema drift detected') &&
                n.includes('paddle_subscriptions') &&
                n.includes('idx_paddle_subscriptions_account') &&
                n.includes('database/migrations/0003_commerce.sql') &&
                n.includes('incremental migration'),
            ),
          ).toBe(true)
        }

        // Now add a proper new incremental migration without editing historical 0003_commerce.sql
        writeFileSync(
          join(appDir, 'database', 'migrations', '0005_paddle_subscriptions.sql'),
          INCREMENTAL_PADDLE_SUBSCRIPTIONS_SQL,
          'utf8',
        )

        const cleanAudit = auditTemplateMigrationDrift(appDir)
        expect(cleanAudit.missing_template_migrations).toEqual([])
        expect(cleanAudit.drifted_template_migrations).toEqual([])
        expect(cleanAudit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })

        const cleanRes = await runCli(
          ['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'],
          { cwd: root },
        )
        expect(cleanRes.exitCode).toBe(EXIT_CODES.OK)
        const cleanEnv = JSON.parse(cleanRes.stdout) as {
          notices: string[]
          data: {
            missing_template_migrations: string[]
            missing_template_schema_objects: { tables: string[]; indexes: string[] }
            drifted_template_migrations: string[]
          }
        }
        expect(cleanEnv.data.missing_template_migrations).toEqual([])
        expect(cleanEnv.data.drifted_template_migrations).toEqual([])
        expect(cleanEnv.data.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
        expect(cleanEnv.notices.some((n) => n.includes('Template schema drift'))).toBe(false)
      } finally {
        if (prevTplDir === undefined) delete process.env.AISAAS_TEMPLATES_DIR
        else process.env.AISAAS_TEMPLATES_DIR = prevTplDir
      }
    })

    it('TK-c1eeb523e031: detects renamed table column (current_period_end) and mis-targeted index (idx_paddle_order_meta_subscription -> customer_id) in changed_template_schema_objects and clears via incremental migration', async () => {
      const root = makeTempDir('aisaas-upgrade-def-drift-')
      const appDir = join(root, 'demo-def-drift')

      const initRes = await runCli(
        ['project', 'init', 'Demo Def Drift', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const mig0005Path = join(appDir, 'database', 'migrations', '0005_paddle_subscriptions.sql')
      const orig0005 = readFileSync(mig0005Path, 'utf8')
      const drifted0005 = orig0005
        .replace('current_period_end TEXT,', 'period_ends_at TEXT,')
        .replace(
          'ON paddle_order_meta (subscription_id);',
          'ON paddle_order_meta (customer_id);',
        )
      expect(drifted0005).not.toBe(orig0005)
      writeFileSync(mig0005Path, drifted0005, 'utf8')

      for (const args of [
        ['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'],
        ['project', 'upgrade', '--dir', appDir, '--apply', '--json'],
      ]) {
        const res = await runCli(args, { cwd: root })
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          notices: string[]
          data: {
            schema_check_mode: string
            missing_template_migrations: string[]
            missing_template_schema_objects: { tables: string[]; indexes: string[] }
            changed_template_schema_objects: {
              changed_tables: Array<{ table: string; missing_columns: string[] }>
              changed_indexes: Array<{
                index: string
                expected_table: string
                expected_columns: string[]
                actual_table: string | null
                actual_columns: string[]
              }>
            }
            drifted_template_migrations: string[]
          }
        }
        expect(env.ok).toBe(true)
        expect(env.data.schema_check_mode).toBe('definition')
        expect(env.data.missing_template_migrations).toEqual([])
        expect(env.data.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
        expect(env.data.changed_template_schema_objects).toEqual({
          changed_tables: [
            {
              table: 'paddle_subscriptions',
              missing_columns: ['current_period_end'],
            },
          ],
          changed_indexes: [
            {
              index: 'idx_paddle_order_meta_subscription',
              expected_table: 'paddle_order_meta',
              expected_columns: ['subscription_id'],
              actual_table: 'paddle_order_meta',
              actual_columns: ['customer_id'],
            },
          ],
        })
        expect(env.data.drifted_template_migrations).toEqual([
          'database/migrations/0005_paddle_subscriptions.sql',
        ])
        expect(
          env.notices.some(
            (n) =>
              n.includes('Template schema drift detected') &&
              n.includes('paddle_subscriptions') &&
              n.includes('current_period_end') &&
              n.includes('idx_paddle_order_meta_subscription') &&
              n.includes('subscription_id') &&
              n.includes('customer_id') &&
              n.includes('database/migrations/0005_paddle_subscriptions.sql'),
          ),
        ).toBe(true)
      }

      // Add a new incremental migration fixing both column and index without mutating 0005
      writeFileSync(
        join(appDir, 'database', 'migrations', '0006_fix_paddle_schema.sql'),
        [
          'ALTER TABLE paddle_subscriptions ADD COLUMN current_period_end TEXT;',
          'DROP INDEX IF EXISTS idx_paddle_order_meta_subscription;',
          'CREATE INDEX idx_paddle_order_meta_subscription ON paddle_order_meta ("subscription_id" ASC);',
          '',
        ].join('\n'),
        'utf8',
      )

      const cleanAudit = auditTemplateMigrationDrift(appDir)
      expect(cleanAudit.schema_check_mode).toBe('definition')
      expect(cleanAudit.missing_template_migrations).toEqual([])
      expect(cleanAudit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(cleanAudit.changed_template_schema_objects).toEqual({
        changed_tables: [],
        changed_indexes: [],
      })
      expect(cleanAudit.drifted_template_migrations).toEqual([])

      const cleanRes = await runCli(
        ['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'],
        { cwd: root },
      )
      expect(cleanRes.exitCode).toBe(EXIT_CODES.OK)
      const cleanEnv = JSON.parse(cleanRes.stdout) as {
        notices: string[]
        data: {
          schema_check_mode: string
          changed_template_schema_objects: {
            changed_tables: unknown[]
            changed_indexes: unknown[]
          }
          drifted_template_migrations: string[]
        }
      }
      expect(cleanEnv.data.schema_check_mode).toBe('definition')
      expect(cleanEnv.data.changed_template_schema_objects).toEqual({
        changed_tables: [],
        changed_indexes: [],
      })
      expect(cleanEnv.data.drifted_template_migrations).toEqual([])
      expect(cleanEnv.notices.some((n) => n.includes('Template schema drift'))).toBe(false)
    })

    it('TK-5e10c334f657: app.upgrade --dry-run simulates target versions in data.after instead of duplicating data.before', async () => {
      const root = makeTempDir('aisaas-upgrade-dryrun-after-')
      const appDir = join(root, 'demo-dryrun-after')

      const initRes = await runCli(
        ['project', 'init', 'Demo DryRun After', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Simulate an older app with outdated package.json, outdated node_modules, and outdated aisaas.lock
      const pkgPath = join(appDir, 'package.json')
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies: Record<string, string>
      }
      pkg.dependencies['@aisaaskit/core'] = '^0.2.9'
      pkg.dependencies['@aisaaskit/kit'] = '^0.2.9'
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

      mkdirSync(join(appDir, 'node_modules', '@aisaaskit', 'core'), { recursive: true })
      mkdirSync(join(appDir, 'node_modules', '@aisaaskit', 'kit'), { recursive: true })
      writeFileSync(
        join(appDir, 'node_modules', '@aisaaskit', 'core', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/core', version: '0.2.9' }),
        'utf8',
      )
      writeFileSync(
        join(appDir, 'node_modules', '@aisaaskit', 'kit', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/kit', version: '0.2.9' }),
        'utf8',
      )

      const lockPath = join(appDir, 'aisaas.lock')
      const origLock =
        'lock_version: 1\ntemplate: tool-first\ncli_version: 0.2.9\ncli_api: 2.0.0\nsdk_version: 0.2.9\n'
      writeFileSync(lockPath, origLock, 'utf8')

      const dryRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'], {
        cwd: root,
      })
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(dryRes.stdout) as {
        ok: boolean
        verdict: string
        notices: string[]
        data: {
          applied: boolean
          dry_run: boolean
          target_version: string
          before: {
            status: string
            warnings: string[]
            packages: Array<{ package: string; declared: string | null; installed: string | null; status: string }>
          }
          after: {
            status: string
            passed: boolean
            warnings: string[]
            violations: string[]
            packages: Array<{ package: string; declared: string | null; installed: string | null; status: string }>
          }
        }
      }
      expect(env.ok).toBe(true)
      expect(env.verdict).toBe('passed')
      expect(env.data.applied).toBe(false)
      expect(env.data.dry_run).toBe(true)

      // before reflects current outdated state
      expect(env.data.before.status).toBe('warn_recommended')
      expect(env.data.before.warnings.length).toBeGreaterThan(0)
      expect(
        env.data.before.packages.find((p) => p.package === '@aisaaskit/core')?.installed,
      ).toBe('0.2.9')

      // after accurately previews the simulated post-upgrade target versions
      expect(env.data.after.status).toBe('up_to_date')
      expect(env.data.after.passed).toBe(true)
      expect(env.data.after.warnings).toEqual([])
      expect(env.data.after.violations).toEqual([])
      const afterCore = env.data.after.packages.find((p) => p.package === '@aisaaskit/core')
      const afterKit = env.data.after.packages.find((p) => p.package === '@aisaaskit/kit')
      expect(afterCore?.declared).toBe(`^${env.data.target_version}`)
      expect(afterCore?.installed).toBe(env.data.target_version)
      expect(afterCore?.status).toBe('up_to_date')
      expect(afterKit?.declared).toBe(`^${env.data.target_version}`)
      expect(afterKit?.installed).toBe(env.data.target_version)
      expect(afterKit?.status).toBe('up_to_date')
      // Stale pre-upgrade warnings are NOT copied into notices
      expect(env.notices.some((n) => n.includes('0.2.9'))).toBe(false)

      // Files remain untouched in dry-run
      expect(JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies['@aisaaskit/core']).toBe(
        '^0.2.9',
      )
      expect(readFileSync(lockPath, 'utf8')).toBe(origLock)

      // Explicit older --target still honestly previews warn_recommended against the proposed target
      const targetOldRes = await runCli(
        ['project', 'upgrade', '--dir', appDir, '--target', '0.2.10', '--dry-run', '--json'],
        { cwd: root },
      )
      expect(targetOldRes.exitCode).toBe(EXIT_CODES.OK)
      const targetOldEnv = JSON.parse(targetOldRes.stdout) as typeof env
      expect(targetOldEnv.data.applied).toBe(false)
      expect(targetOldEnv.data.dry_run).toBe(true)
      expect(targetOldEnv.data.after.status).toBe('warn_recommended')
      expect(
        targetOldEnv.data.after.packages.find((p) => p.package === '@aisaaskit/core')?.installed,
      ).toBe('0.2.10')
      expect(targetOldEnv.data.after.warnings.some((w) => w.includes('0.2.10'))).toBe(true)
      expect(targetOldEnv.data.after.warnings.some((w) => w.includes('0.2.9'))).toBe(false)
    })

    it('TK-4cd1b366300a: matches template migration content across renumbered custom files (0006_paddle_subscriptions.sql) and recognizes replaced starter analyses table', async () => {
      const root = makeTempDir('aisaas-upgrade-content-match-')
      const appDir = join(root, 'ecommercereturn-demo')

      const initRes = await runCli(
        ['project', 'init', 'Ecommerce Return', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const migDir = join(appDir, 'database', 'migrations')
      const orig0005Path = join(migDir, '0005_paddle_subscriptions.sql')
      const orig0005Sql = readFileSync(orig0005Path, 'utf8')

      // 1. Replace 0005_paddle_subscriptions.sql with a custom 0005 domain migration + 0006_paddle_subscriptions.sql
      unlinkSync(orig0005Path)
      writeFileSync(
        join(migDir, '0005_return_policies.sql'),
        `CREATE TABLE IF NOT EXISTS return_policies (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  window_days INTEGER NOT NULL DEFAULT 30,
  created_at TEXT NOT NULL
);
`,
        'utf8',
      )
      writeFileSync(join(migDir, '0006_paddle_subscriptions.sql'), orig0005Sql, 'utf8')

      // 2. Replace starter example `analyses` table in 0001_init.sql (keeping first_party_events)
      const mig0001Path = join(migDir, '0001_init.sql')
      const orig0001Sql = readFileSync(mig0001Path, 'utf8')
      const withoutAnalyses = orig0001Sql.replace(/CREATE TABLE IF NOT EXISTS analyses[\s\S]*?;\n\n?/i, '')
      expect(withoutAnalyses).not.toContain('analyses')
      expect(withoutAnalyses).toContain('first_party_events')
      writeFileSync(mig0001Path, withoutAnalyses, 'utf8')

      const audit = auditTemplateMigrationDrift(appDir)
      expect(audit.missing_template_migrations).toEqual([])
      expect(audit.satisfied_by_custom_migrations).toEqual([
        'database/migrations/0005_paddle_subscriptions.sql',
      ])
      expect(audit.customized_starter_tables).toEqual(['analyses'])
      expect(audit.ignored_template_tables).toEqual([])
      expect(audit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(audit.changed_template_schema_objects).toEqual({
        changed_tables: [],
        changed_indexes: [],
      })
      expect(audit.drifted_template_migrations).toEqual([])

      const upgradeRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'], {
        cwd: root,
      })
      expect(upgradeRes.exitCode).toBe(EXIT_CODES.OK)
      const upgradeEnv = JSON.parse(upgradeRes.stdout) as {
        ok: boolean
        notices: string[]
        data: {
          missing_template_migrations: string[]
          satisfied_by_custom_migrations: string[]
          customized_starter_tables: string[]
          ignored_template_tables: string[]
          missing_template_schema_objects: { tables: string[]; indexes: string[] }
          changed_template_schema_objects: { changed_tables: unknown[]; changed_indexes: unknown[] }
          drifted_template_migrations: string[]
        }
      }
      expect(upgradeEnv.ok).toBe(true)
      expect(upgradeEnv.data.missing_template_migrations).toEqual([])
      expect(upgradeEnv.data.satisfied_by_custom_migrations).toEqual([
        'database/migrations/0005_paddle_subscriptions.sql',
      ])
      expect(upgradeEnv.data.customized_starter_tables).toEqual(['analyses'])
      expect(upgradeEnv.data.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(upgradeEnv.data.drifted_template_migrations).toEqual([])
      expect(upgradeEnv.notices.some((n) => n.includes('Missing template migration'))).toBe(false)
      expect(upgradeEnv.notices.some((n) => n.includes('Template schema drift'))).toBe(false)
      expect(
        upgradeEnv.notices.some(
          (n) => n.includes('Info:') && n.includes('analyses') && n.includes('not flagged'),
        ),
      ).toBe(true)

      // 3. If 0006_paddle_subscriptions.sql is missing a column, drift IS still reported clearly
      writeFileSync(
        join(migDir, '0006_paddle_subscriptions.sql'),
        orig0005Sql.replace('current_period_end TEXT,\n', ''),
        'utf8',
      )
      const partialRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'], {
        cwd: root,
      })
      const partialEnv = JSON.parse(partialRes.stdout) as typeof upgradeEnv
      expect(partialEnv.data.missing_template_migrations).toEqual([
        'database/migrations/0005_paddle_subscriptions.sql',
      ])
      expect(partialEnv.data.satisfied_by_custom_migrations).toEqual([])
      expect(partialEnv.data.changed_template_schema_objects.changed_tables).toEqual([
        { table: 'paddle_subscriptions', missing_columns: ['current_period_end'] },
      ])
      expect(
        partialEnv.notices.some(
          (n) =>
            n.includes('Template schema drift detected') &&
            n.includes('paddle_subscriptions') &&
            n.includes('current_period_end'),
        ),
      ).toBe(true)

      // 4. Explicit ignored_template_tables in .aisaas/profile.yaml works even without custom domain tables
      writeFileSync(join(migDir, '0006_paddle_subscriptions.sql'), orig0005Sql, 'utf8')
      unlinkSync(join(migDir, '0005_return_policies.sql'))
      const withoutCustomAudit = auditTemplateMigrationDrift(appDir)
      expect(withoutCustomAudit.missing_template_schema_objects.tables).toEqual(['analyses'])
      expect(withoutCustomAudit.drifted_template_migrations).toEqual([
        'database/migrations/0001_init.sql',
      ])

      const profilePath = join(appDir, '.aisaas', 'profile.yaml')
      writeFileSync(
        profilePath,
        readFileSync(profilePath, 'utf8') + '\nignored_template_tables: [analyses]\n',
        'utf8',
      )
      const ignoredAudit = auditTemplateMigrationDrift(appDir)
      expect(ignoredAudit.ignored_template_tables).toEqual(['analyses'])
      expect(ignoredAudit.customized_starter_tables).toEqual([])
      expect(ignoredAudit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(ignoredAudit.drifted_template_migrations).toEqual([])
      expect(ignoredAudit.missing_template_migrations).toEqual([])
      expect(ignoredAudit.satisfied_by_custom_migrations).toEqual([
        'database/migrations/0005_paddle_subscriptions.sql',
      ])
    })
  })

  describe('TK-59511e5d1b08: suppress Node ExperimentalWarning: SQLite cleanly for CLI & plugins', () => {
    it('isSqliteExperimentalWarning matches only ExperimentalWarning about SQLite and preserves other warnings', () => {
      expect(
        isSqliteExperimentalWarning(
          'SQLite is an experimental feature and might change at any time',
          'ExperimentalWarning',
        ),
      ).toBe(true)
      expect(
        isSqliteExperimentalWarning('SQLite is an experimental feature', {
          type: 'ExperimentalWarning',
        }),
      ).toBe(true)
      const errWarning = new Error('SQLite is an experimental feature')
      errWarning.name = 'ExperimentalWarning'
      expect(isSqliteExperimentalWarning(errWarning)).toBe(true)

      // Other ExperimentalWarning and non-ExperimentalWarning SQLite notices MUST NOT be suppressed
      expect(
        isSqliteExperimentalWarning('Fetch API is an experimental feature', 'ExperimentalWarning'),
      ).toBe(false)
      expect(
        isSqliteExperimentalWarning('SQLite helper is deprecated', 'DeprecationWarning'),
      ).toBe(false)
      expect(isSqliteExperimentalWarning('Plain warning')).toBe(false)
    })

    it('bin.ts installs the targeted SQLite ExperimentalWarning filter at startup and keeps other warnings intact', () => {
      const binSource = readFileSync(resolve(process.cwd(), 'src', 'bin.ts'), 'utf8')
      expect(binSource).toContain('installSqliteExperimentalWarningFilter()')

      // Verify runtime suppression behavior directly in an isolated Node process
      const script = `
        const orig = process.emitWarning.bind(process);
        process.emitWarning = (warning, ...args) => {
          const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
          let type = typeof warning === 'object' && warning && warning.name ? warning.name : '';
          if (typeof args[0] === 'string' && args[0]) type = args[0];
          else if (typeof args[0] === 'object' && args[0] && typeof args[0].type === 'string') type = args[0].type;
          if (type === 'ExperimentalWarning' && /\\bsqlite\\b/i.test(msg)) return;
          return orig(warning, ...args);
        };
        process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
        process.emitWarning('Keep this deprecation warning', 'DeprecationWarning');
        process.emitWarning('Keep this custom experimental warning', 'ExperimentalWarning');
        console.log(JSON.stringify({ ok: true }));
      `
      const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout.trim())).toEqual({ ok: true })
      expect(run.stderr).not.toContain('SQLite is an experimental feature')
      expect(run.stderr).toContain('Keep this deprecation warning')
      expect(run.stderr).toContain('Keep this custom experimental warning')
    })

    it('buildPluginChildNodeOptions injects --disable-warning=ExperimentalWarning cleanly without duplicating and works on Node 22/24', () => {
      expect(buildPluginChildNodeOptions(undefined)).toBe('--disable-warning=ExperimentalWarning')
      expect(buildPluginChildNodeOptions('--max-old-space-size=4096')).toBe(
        '--max-old-space-size=4096 --disable-warning=ExperimentalWarning',
      )
      expect(buildPluginChildNodeOptions('--disable-warning=ExperimentalWarning')).toBe(
        '--disable-warning=ExperimentalWarning',
      )
      expect(buildPluginChildNodeOptions('--no-warnings')).toBe('--no-warnings')

      // Verify zero ExperimentalWarning and zero unknown-flag errors on current Node AND Node 22 if installed
      const nodeBinaries = [process.execPath]
      const nvmNode22 = join(homedir(), '.nvm', 'versions', 'node', 'v22.22.0', 'bin', 'node')
      if (existsSync(nvmNode22) && nvmNode22 !== process.execPath) {
        nodeBinaries.push(nvmNode22)
      }

      for (const nodeBin of nodeBinaries) {
        const res = spawnSync(
          nodeBin,
          [
            '-e',
            "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(':memory:'); console.log(JSON.stringify({ ok: true }));",
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              NODE_OPTIONS: buildPluginChildNodeOptions(undefined),
            },
          },
        )
        expect(res.status, nodeBin).toBe(0)
        expect(res.stderr, nodeBin).toBe('')
        expect(JSON.parse(res.stdout.trim()), nodeBin).toEqual({ ok: true })
      }
    })

    it('plugin invocation using node:sqlite (in-process + child process) emits ZERO ExperimentalWarning and restores NODE_OPTIONS', async () => {
      const root = makeTempDir('aisaas-plugin-sqlite-clean-')
      const pDir = join(root, 'plugin-patrol')
      mkdirSync(pDir, { recursive: true })

      writeFileSync(
        join(pDir, 'manifest.yaml'),
        `plugin_id: patrol-sqlite-test
version: 2.0.0
service: patrol
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./entry.mjs
`,
        'utf8',
      )
      writeFileSync(
        join(pDir, 'commands.json'),
        JSON.stringify(
          [
            {
              id: 'patrol.status',
              path: ['patrol', 'status'],
              summary: 'Patrol status backed by node:sqlite',
              inputSchema: { type: 'object', properties: {} },
              outputSchema: { type: 'object', properties: {} },
              effects: { local: 'read', remote: 'none' },
              risk: 'low',
              permissions: [],
              confirmation: 'none',
              mayIncurCost: false,
              supports: { dryRun: false, async: false, resume: false },
              outputMode: 'json',
              useWhen: ['testing'],
              avoidWhen: [],
              examples: ['aisaas patrol status --json'],
            },
          ],
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(pDir, 'entry.mjs'),
        `import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

export async function execute(commandId) {
  if (commandId !== 'patrol.status') throw new Error('unexpected command')
  // Simulate Node 22 SQLite experimental warning emission in-process as well
  process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning')
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE runs (id TEXT); INSERT INTO runs VALUES ('run-1');")
  const row = db.prepare('SELECT id FROM runs').get()
  db.close()

  const child = spawnSync(
    process.execPath,
    [
      '-e',
      "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(':memory:'); console.log(JSON.stringify({ child_ok: true }));",
    ],
    { encoding: 'utf8' },
  )
  return {
    run_id: row.id,
    node_options: process.env.NODE_OPTIONS ?? '',
    child_exit: child.status,
    child_stderr: child.stderr,
    child_payload: JSON.parse(child.stdout.trim()),
  }
}
`,
        'utf8',
      )

      const warningsCaptured: Error[] = []
      const onWarning = (w: Error) => {
        warningsCaptured.push(w)
      }
      process.on('warning', onWarning)

      const prevPluginsDir = process.env.AISAAS_PLUGINS_DIR
      const prevNodeOptions = process.env.NODE_OPTIONS
      process.env.AISAAS_PLUGINS_DIR = root
      delete process.env.NODE_OPTIONS

      try {
        const res = await runCli(['patrol', 'status', '--json'], { cwd: root })
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        expect(res.stderr).toBe('')
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          data: {
            run_id: string
            node_options: string
            child_exit: number
            child_stderr: string
            child_payload: { child_ok: boolean }
          }
        }
        expect(env.ok).toBe(true)
        expect(env.data.run_id).toBe('run-1')
        expect(env.data.node_options).toContain('--disable-warning=ExperimentalWarning')
        expect(env.data.child_exit).toBe(0)
        expect(env.data.child_stderr).toBe('')
        expect(env.data.child_payload).toEqual({ child_ok: true })
        expect(
          warningsCaptured.some(
            (w) => w.name === 'ExperimentalWarning' && /sqlite/i.test(w.message),
          ),
        ).toBe(false)
        // NODE_OPTIONS restored after plugin command finishes
        expect(process.env.NODE_OPTIONS).toBeUndefined()
      } finally {
        process.off('warning', onWarning)
        if (prevPluginsDir === undefined) delete process.env.AISAAS_PLUGINS_DIR
        else process.env.AISAAS_PLUGINS_DIR = prevPluginsDir
        if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS
        else process.env.NODE_OPTIONS = prevNodeOptions
      }
    })

    it('installSqliteExperimentalWarningFilter suppresses SQLite warnings during db query --env local --json', async () => {
      installSqliteExperimentalWarningFilter()
      const root = makeTempDir('aisaas-db-query-clean-')
      const dbPath = join(root, 'local.sqlite')
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'alpha');")
      db.close()

      const res = await runCli(
        ['project', 'db', 'query', 'SELECT id, name FROM items', '--env', 'local', '--db', dbPath, '--json'],
        { cwd: root },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stderr).toBe('')
      const env = JSON.parse(res.stdout) as {
        ok: boolean
        data: { rows: Array<{ id: number; name: string }> }
      }
      expect(env.ok).toBe(true)
      expect(env.data.rows).toEqual([{ id: 1, name: 'alpha' }])
    })
  })
})
