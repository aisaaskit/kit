import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  detectManagedModules,
  KNOWN_PLATFORM_FIXES,
  KNOWN_TEMPLATE_HASHES,
  matchTemplateCopy,
  stripCodeComments,
  templateCopyHash,
} from '../services/project/managed-modules.js'

const tempDirs: string[] = []
const savedTemplatesDir = process.env.AISAAS_TEMPLATES_DIR
const injectedHashes: Array<[string, string]> = []

afterEach(() => {
  if (savedTemplatesDir === undefined) delete process.env.AISAAS_TEMPLATES_DIR
  else process.env.AISAAS_TEMPLATES_DIR = savedTemplatesDir
  while (injectedHashes.length > 0) {
    const [file, hash] = injectedHashes.pop()!
    KNOWN_TEMPLATE_HASHES[file] = (KNOWN_TEMPLATE_HASHES[file] ?? []).filter(([h]) => h !== hash)
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFiles(root: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return root
}

const BASE_FILES = {
  'package.json': JSON.stringify({ name: 'fixture-app', dependencies: { '@aisaaskit/kit': '0.2.15' } }),
  'aisaas.config.ts': "export default { projectId: 'fixture-app', template: 'tool-first' }\n",
}

/** An "old template" style inline commerce copy (pre-fix patterns, no kit import). */
const OLD_COMMERCE = `import type { Hono } from 'hono'
const PADDLE_API = 'https://sandbox-api.paddle.com'
const PROJECT = '{{APP_SLUG}}'
export function registerCommerceRoutes(app: Hono) {
  app.post('/api/billing/checkout', async (c) => {
    const res = await fetch(PADDLE_API + '/transactions', { method: 'POST' })
    return c.json(await res.json())
  })
  app.post('/api/billing/webhook', async (c) => {
    const sig = c.req.header('paddle-signature')
    const row = await c.env.DB.prepare('SELECT 1').first<{ ok: number }>()
    await c.env.DB.prepare('INSERT INTO subscriptions (id) VALUES (?)').bind(sig).run()
    return c.json({ ok: row, project: PROJECT })
  })
}
`

const OLD_TRACKING_INDEX = `export async function handleCollectEvents(c) {
  const parsed = parseCollectEventPayloads(await c.req.json())
  for (const item of parsed.events) {
    const forwarded = { env: item.env ?? c.env.ENVIRONMENT, name: item.event_name }
    await c.env.DB.prepare('INSERT INTO first_party_events (id) VALUES (?)').bind(forwarded.name).run()
  }
}
`

const OLD_BILLING_PAGE = `function renderBillingState(state) {
  for (const card of planCards) {
    card.hidden = Boolean(state.paddle)
  }
}
`

function ejectedOldTemplateApp(): string {
  const root = makeDir('aisaas-v0216-ejected-')
  const commerce = OLD_COMMERCE.split('{{APP_SLUG}}').join('fixture-app')
  const hash = templateCopyHash(OLD_COMMERCE)
  KNOWN_TEMPLATE_HASHES['server/commerce.ts'] = [...(KNOWN_TEMPLATE_HASHES['server/commerce.ts'] ?? []), [hash, 'v0.2.0@fixture']]
  injectedHashes.push(['server/commerce.ts', hash])
  return writeFiles(root, {
    ...BASE_FILES,
    'server/commerce.ts': commerce.replace(/\n/g, '\r\n'), // CRLF must not break template matching
    'server/index.ts': OLD_TRACKING_INDEX,
    'public/js/billing-page.js': OLD_BILLING_PAGE,
    'web/src/lib/tracker.ts': "import { createBrowserTracker } from '@aisaaskit/kit/browser'\nexport const t = createBrowserTracker({})\n",
  })
}

function fakeTemplatesDir(thinCommerce: string): string {
  const root = makeDir('aisaas-v0216-templates-')
  writeFiles(root, { 'tool-first/server/commerce.ts': thinCommerce })
  process.env.AISAAS_TEMPLATES_DIR = root
  return root
}

const THIN_COMMERCE = `import { registerCommerce } from '@aisaaskit/kit/commerce'
import type { Hono } from 'hono'
export function registerCommerceRoutes(app: Hono) {
  registerCommerce(app, { projectId: '{{APP_SLUG}}' })
}
`

function installFakeKit(appDir: string, exportsMap: Record<string, string>): void {
  writeFiles(appDir, {
    'node_modules/@aisaaskit/kit/package.json': JSON.stringify({ name: '@aisaaskit/kit', exports: exportsMap }),
  })
}

describe('v0.2.16 managed-modules detector', () => {
  it('classifies a fully managed app (kit imports for all four modules)', () => {
    const app = writeFiles(makeDir('aisaas-v0216-managed-'), {
      ...BASE_FILES,
      'server/index.ts': "import { registerCommerce } from '@aisaaskit/kit/commerce'\nimport { createCollectHandler } from '@aisaaskit/kit/tracking'\nregisterCommerce(app)\napp.post('/e', createCollectHandler())\n",
      'web/src/lib/tracker.ts': "import { createBrowserTracker } from '@aisaaskit/kit/browser'\nexport const tracker = createBrowserTracker({})\n",
      'public/js/billing-page.js': "window.AisaasKit.mountBillingPage(document.querySelector('#billing'))\n",
    })
    const report = detectManagedModules(app)
    expect(report.summary).toEqual({
      managed: ['commerce', 'tracking-server', 'tracking-browser', 'billing-ui'],
      ejected: [],
      absent: ['ai-meter', 'shield', 'email', 'flags', 'ssrf', 'telemetry-lite'],
    })
    for (const m of report.modules.filter((x) => x.status === 'managed')) {
      expect(m.receives_sdk_fixes).toBe(true)
      expect(m.evidence.managed_imports.length).toBeGreaterThan(0)
      expect(m.adopt_hint).toBeNull()
    }
    expect(report.p1_security_gaps).toEqual([])
  })

  it('reports every module absent for an empty app', () => {
    const app = writeFiles(makeDir('aisaas-v0216-absent-'), BASE_FILES)
    const report = detectManagedModules(app)
    expect(report.summary.absent).toEqual([
      'commerce',
      'tracking-server',
      'tracking-browser',
      'billing-ui',
      'ai-meter',
      'shield',
      'email',
      'flags',
      'ssrf',
      'telemetry-lite',
    ])
  })

  it('flags ejected old-template copies with evidence, template version and missing fixes', () => {
    const app = ejectedOldTemplateApp()
    const report = detectManagedModules(app)
    expect(report.summary.ejected).toEqual(['commerce', 'tracking-server', 'billing-ui'])
    expect(report.summary.managed).toEqual(['tracking-browser'])

    const commerce = report.modules.find((m) => m.module === 'commerce')!
    expect(commerce.evidence.implementation_files[0]).toMatchObject({
      file: 'server/commerce.ts',
      template_match: 'v0.2.0@fixture',
    })
    expect(commerce.evidence.implementation_files[0].signals).toEqual(
      expect.arrayContaining(['paddle_api', 'webhook_signature', 'billing_routes', 'subscription_sql']),
    )
    expect(commerce.customized).toBe(false)
    expect(commerce.loc).toBeGreaterThan(10)
    expect(commerce.missing_fixes.map((f) => f.ticket).sort()).toEqual(['TK-11a65dc0cd67', 'TK-342daec3dc25'])
    expect(commerce.missing_fixes.find((f) => f.ticket === 'TK-342daec3dc25')).toMatchObject({ line: 11, confidence: 'low' })
    expect(commerce.adopt_hint).toBe(`aisaaskit project adopt commerce --dry-run --dir ${report.dir}`)

    const tracking = report.modules.find((m) => m.module === 'tracking-server')!
    expect(tracking.missing_fixes).toEqual([expect.objectContaining({ ticket: 'TK-6539961cc955', severity: 'P1', security: true, line: 4 })])
    expect(report.p1_security_gaps).toEqual([expect.objectContaining({ module: 'tracking-server', ticket: 'TK-6539961cc955' })])

    const billing = report.modules.find((m) => m.module === 'billing-ui')!
    expect(billing.missing_fixes.map((f) => f.ticket)).toEqual(['TK-cc6a18497396'])
  })

  it('does not report fixes that are present, or bug patterns only mentioned in comments', () => {
    const app = writeFiles(makeDir('aisaas-v0216-fixed-'), {
      ...BASE_FILES,
      'server/commerce.ts': `const API = 'https://api.paddle.com'
app.post('/api/billing/checkout', async (c) => {
  // transaction_checkout_url_domain_is_not_approved is handled below
  if (err.code === 'transaction_checkout_url_domain_is_not_approved') return null
  const row = (await db.prepare('x').first<{ a: number }>()) ?? null
})
`,
      'server/index.ts': `// never trust client-supplied item.env
/* item.env ?? x */
export async function handleCollectEvents(c) {
  const envName = normalizeRuntimeEnv(c.env.ENVIRONMENT)
  await c.env.DB.prepare('INSERT INTO first_party_events (id) VALUES (?)').bind(envName).run()
}
`,
      'public/js/billing-page.js': '// Never set card.hidden = true after first paint\nfunction renderBillingState() { card.hidden = false }\n',
    })
    const report = detectManagedModules(app)
    expect(report.summary.ejected).toEqual(['commerce', 'tracking-server', 'billing-ui'])
    for (const m of report.modules) expect(m.missing_fixes).toEqual([])
    expect(report.p1_security_gaps).toEqual([])
  })

  it('keeps the heuristics table data-driven with unique tickets for known modules', () => {
    const tickets = KNOWN_PLATFORM_FIXES.map((f) => f.ticket)
    expect(new Set(tickets).size).toBe(tickets.length)
    expect(tickets).toEqual(
      expect.arrayContaining(['TK-11a65dc0cd67', 'TK-6539961cc955', 'TK-cc6a18497396', 'TK-342daec3dc25']),
    )
    expect(KNOWN_PLATFORM_FIXES.filter((f) => f.security).map((f) => f.ticket)).toEqual(['TK-6539961cc955'])
    expect(stripCodeComments("const u = 'https://api.paddle.com' // c\n/* a\nb */x")).toBe("const u = 'https://api.paddle.com' \n\nx")
  })

  it('matches unmodified template copies across slug substitution, CRLF and trailing whitespace', () => {
    fakeTemplatesDir(THIN_COMMERCE)
    const appCopy = THIN_COMMERCE.split('{{APP_SLUG}}').join('acme-tool').replace(/\n/g, '  \r\n')
    expect(matchTemplateCopy('server/commerce.ts', appCopy, ['acme-tool'])).toBe('current-cli-template')
    expect(matchTemplateCopy('server/commerce.ts', appCopy + '\n// mine', ['acme-tool'])).toBeNull()
  })
})

describe('v0.2.16 app verify / app upgrade / app module integration', () => {
  it('app verify adds sdk.managed_modules: warns by default, fails under --strict on a P1 gap', async () => {
    const app = ejectedOldTemplateApp()
    const res = await runCli(['project', 'verify', '--dir', app, '--json'])
    const out = JSON.parse(res.stdout)
    const check = out.data.checks.find((c: { id: string }) => c.id === 'sdk.managed_modules')
    expect(check.passed).toBe(true)
    expect(check.message).toContain('P1 security gap')
    expect(out.data.managed_modules.summary.ejected).toEqual(['commerce', 'tracking-server', 'billing-ui'])

    const strict = await runCli(['project', 'verify', '--dir', app, '--strict', '--json'])
    expect(strict.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const strictCheck = JSON.parse(strict.stdout).data.checks.find((c: { id: string }) => c.id === 'sdk.managed_modules')
    expect(strictCheck.passed).toBe(false)
  })

  it('app verify --strict does not fail just for being ejected (no P1 gap)', async () => {
    const app = writeFiles(makeDir('aisaas-v0216-ejected-safe-'), {
      ...BASE_FILES,
      'public/js/paddle-pay.js': "Paddle.Initialize({ token: 'x' })\n",
    })
    const res = await runCli(['project', 'verify', '--dir', app, '--strict', '--json'])
    const check = JSON.parse(res.stdout).data.checks.find((c: { id: string }) => c.id === 'sdk.managed_modules')
    expect(check.passed).toBe(true)
    expect(check.message).toContain('will NOT receive SDK fixes automatically')
  })

  it('app upgrade --dry-run and --apply list ejected_modules with notice and app adopt hint', async () => {
    const app = ejectedOldTemplateApp()
    const res = await runCli(['project', 'upgrade', '--dir', app, '--dry-run', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const out = JSON.parse(res.stdout)
    expect(out.data.managed_modules.ejected).toEqual(['commerce', 'tracking-server', 'billing-ui'])
    const commerce = out.data.ejected_modules.find((m: { module: string }) => m.module === 'commerce')
    expect(commerce.files).toEqual(['server/commerce.ts'])
    expect(commerce.message).toContain('will NOT receive SDK fixes automatically')
    expect(commerce.adopt_hint).toContain('aisaaskit project adopt commerce --dry-run')
    expect(JSON.stringify(out.notices ?? out.meta ?? out)).toContain('will NOT receive SDK fixes automatically')

    const applied = await runCli(['project', 'upgrade', '--dir', app, '--apply', '--json'])
    expect(applied.exitCode).toBe(EXIT_CODES.OK)
    const appliedOut = JSON.parse(applied.stdout)
    expect(appliedOut.data.ejected_modules.map((m: { module: string }) => m.module)).toEqual([
      'commerce',
      'tracking-server',
      'billing-ui',
    ])
    expect(JSON.stringify(appliedOut.notices)).toContain('will NOT receive SDK fixes automatically')
  })

  it('app adopt <module> --dry-run plans without writing; --apply replaces an unmodified copy with kit wiring', async () => {
    const app = ejectedOldTemplateApp()
    fakeTemplatesDir(THIN_COMMERCE)
    installFakeKit(app, { '.': './dist/index.js', './commerce': './dist/commerce.js' })
    const before = readFileSync(join(app, 'server/commerce.ts'), 'utf8')

    const dry = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--dry-run', '--json'])
    expect(dry.exitCode).toBe(EXIT_CODES.OK)
    const plan = JSON.parse(dry.stdout).data
    expect(plan.can_apply).toBe(true)
    expect(plan.applied).toBe(false)
    expect(plan.hook_points.length).toBeGreaterThan(0)
    expect(plan.steps).toEqual([
      expect.objectContaining({
        action: 'replace_with_kit_wiring',
        file: 'server/commerce.ts',
        from_template_version: 'v0.2.0@fixture',
      }),
    ])
    expect(readFileSync(join(app, 'server/commerce.ts'), 'utf8')).toBe(before)

    const applied = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--apply', '--json'])
    expect(applied.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(applied.stdout).data.modified_files).toEqual(['server/commerce.ts'])
    const after = readFileSync(join(app, 'server/commerce.ts'), 'utf8')
    expect(after).toContain("from '@aisaaskit/kit/commerce'")
    expect(after).toContain("projectId: 'fixture-app'")
    expect(detectManagedModules(app).modules.find((m) => m.module === 'commerce')!.status).toBe('managed')
  })

  it('app adopt <module> --apply refuses a customized copy and non-template copies cleanly listing hook points', async () => {
    const app = ejectedOldTemplateApp()
    writeFileSync(join(app, 'server/commerce.ts'), OLD_COMMERCE + '\n// my custom pricing tweak\n', 'utf8')
    fakeTemplatesDir(THIN_COMMERCE)
    installFakeKit(app, { './commerce': './dist/commerce.js', './tracking': './dist/tracking.js' })

    const dry = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--dry-run', '--json'])
    const plan = JSON.parse(dry.stdout).data
    expect(plan.can_apply).toBe(false)
    expect(plan.blockers.map((b: { code: string }) => b.code)).toEqual(['MODULE_CUSTOMIZED'])

    const res = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--apply', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const err = JSON.parse(res.stdout).error
    expect(err.code).toBe('MODULE_CUSTOMIZED')
    expect(err.hint).toContain('registerCommerce')
    expect(readFileSync(join(app, 'server/commerce.ts'), 'utf8')).toContain('my custom pricing tweak')

    // Non-template file only (server/index.ts for tracking-server) also refuses cleanly with MODULE_CUSTOMIZED
    const nonTpl = await runCli(['project', 'adopt', 'tracking-server', '--dir', app, '--apply', '--json'])
    expect(nonTpl.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const nonTplErr = JSON.parse(nonTpl.stdout).error
    expect(nonTplErr.code).toBe('MODULE_CUSTOMIZED')
    expect(nonTplErr.reason).toContain('server/index.ts')
    expect(nonTplErr.hint).toContain('@aisaaskit/kit/tracking')
  })

  it('app adopt <module> rejects unknown modules with --dir and exposes module schema via schema app adopt', async () => {
    const app = ejectedOldTemplateApp()
    const bad = await runCli(['project', 'adopt', 'payments', '--dir', app, '--json'])
    expect(bad.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(bad.stdout).error.code).toBe('INVALID_MODULE')

    const schema = await runCli(['schema', 'project adopt', '--json'])
    expect(schema.exitCode).toBe(EXIT_CODES.OK)
    const cmd = JSON.parse(schema.stdout).data.command
    expect(cmd.id).toBe('project.adopt')
    expect(cmd.inputSchema.properties.module.enum).toEqual([
      'commerce',
      'tracking-server',
      'tracking-browser',
      'billing-ui',
      'ai-meter',
      'shield',
      'email',
      'flags',
      'ssrf',
      'telemetry-lite',
    ])
    expect(cmd.inputSchema.properties.apply.type).toBe('boolean')
  })

  it('app adopt <module> --apply refuses when the kit subpath is not installed or the CLI template is still inline', async () => {
    const app = ejectedOldTemplateApp()
    fakeTemplatesDir(THIN_COMMERCE)
    const noKit = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--apply', '--json'])
    expect(noKit.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
    expect(JSON.parse(noKit.stdout).error.code).toBe('KIT_MODULE_NOT_INSTALLED')

    installFakeKit(app, { './commerce': './dist/commerce.js' })
    fakeTemplatesDir(OLD_COMMERCE)
    const inline = await runCli(['project', 'adopt', 'commerce', '--dir', app, '--apply', '--json'])
    expect(inline.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
    expect(JSON.parse(inline.stdout).error.code).toBe('KIT_WIRING_UNAVAILABLE')
    expect(existsSync(join(app, 'server/commerce.ts'))).toBe(true)
  })
})
