import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { compareSemver, DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CLI_API_VERSION, CLI_VERSION, resolveTemplatesDir } from '../../core/constants.js'
import { CliExecutionError, type CommandResult, okResult } from '../../core/envelope.js'
import { ensureAisaasRuntimeGitignore } from '../../core/git.js'
import { ensureWranglerTriggersCronsInProject } from '../../core/wrangler.js'
import type { CommandContext } from '../../core/registry.js'
import { parseYaml, stringifyYaml } from '../../core/yaml.js'
import { compileAppGraph } from './graph.js'
import {
  addAgentCapability,
  addCreditsCapability,
  addEmailCapability,
  addExtensionCapability,
  addMcpServerCapability,
} from './capabilities/index.js'
import {
  type AddExtractorCapabilityResult,
  APP_CAPABILITIES,
  type AppCapability,
  EXTRACTOR_CAPABILITY_ALIASES,
  EXTRACTOR_MODULES,
  type ExtractorModule,
  INIT_THEME_PRESETS,
  type InitThemePresetId,
} from './types.js'
import { APP_INIT_SPEC } from './specs.js'
import {
  copyTemplateDir,
  deriveSandboxDomain,
  formatYamlScalar,
  sanitizeDomain,
  scaffoldMlWorkspace,
  toSlug,
  updateConfigCapabilities,
} from './shared.js'
import { addExtractorCapability, collectRequiredExtractorEnvVars } from './extractors.js'

function applyToolFirstMinimalPrune(
  targetDir: string,
  meta: { appName: string; slug: string; domain: string; sandboxDomain: string },
  createdFiles: string[],
): string[] {
  const removePaths = [
    'database',
    'server/commerce.ts',
    'server/workspace.ts',
    'server/jobs',
    'server/services',
    'server/actions',
    'server/kit.ts',
    'shared/schemas.ts',
    'public/js',
    'web/src/pages/AccountPage.tsx',
    'web/src/pages/BillingPage.tsx',
    'web/src/pages/LoginPage.tsx',
    'web/src/pages/PricingPage.tsx',
    'web/src/pages/LegalPage.tsx',
    'web/src/components/Workspace.tsx',
    'web/src/components/ToolWorkbench.tsx',
    'web/src/components/ui',
    'web/src/lib/auth.tsx',
    'web/src/lib/tracker.ts',
    'tests/commerce.test.mjs',
    'tests/business.mjs',
  ]

  for (const rel of removePaths) {
    const abs = resolve(targetDir, rel)
    if (existsSync(abs)) {
      rmSync(abs, { recursive: true, force: true })
    }
  }

  const minimalServerIndex = `import { Hono } from 'hono'
import {
  buildFaqPageJsonLd,
  buildWebApplicationJsonLd,
  createUtf8StaticTextMiddleware,
} from '@aisaaskit/kit/seo'
import { FAQ_ITEMS, LANDING_META } from '../web/src/data/landing.js'

export interface EnvBindings {
  ENVIRONMENT?: string
  ROBOTS_NOINDEX?: string
  ASSETS?: {
    fetch(request: Request): Promise<Response>
  }
}

const DEFAULT_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

export const app = new Hono<{ Bindings: EnvBindings }>()

function isSandboxNoindex(c: { env?: EnvBindings; req: { url: string } }): boolean {
  if (c.env?.ENVIRONMENT === 'sandbox' || c.env?.ROBOTS_NOINDEX === 'true') return true
  try {
    return new URL(c.req.url).hostname.endsWith('.workers.dev')
  } catch {
    return false
  }
}

export function enrichHtmlForRoute(
  html: string,
  _pathname: string,
  envNoindex: boolean,
  ssrRootHtml?: string,
): string {
  const robotsTag = envNoindex
    ? '<meta name="robots" content="noindex, nofollow" />'
    : '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />'
  const jsonLd = [
    buildWebApplicationJsonLd({
      name: ${JSON.stringify(meta.appName)},
      url: ${JSON.stringify(`https://${meta.domain}/`)},
      description: LANDING_META.description,
      applicationCategory: 'UtilitiesApplication',
      operatingSystem: 'Web',
      price: '0',
      priceCurrency: 'USD',
    }),
    buildFaqPageJsonLd(FAQ_ITEMS),
  ]
    .map((item) => \`<script type="application/ld+json">\${JSON.stringify(item).replace(/</g, '\\\\u003c')}</script>\`)
    .join('\\n    ')

  let next = html
  if (next.includes('<!--AISAAS_ROBOTS-->')) {
    next = next.replace('<!--AISAAS_ROBOTS-->', robotsTag)
  } else {
    next = next.replace(/<meta\\s+name="robots"\\s+content="[^"]*"\\s*\\/?>/i, robotsTag)
  }
  if (next.includes('<!--AISAAS_JSONLD-->')) {
    next = next.replace('<!--AISAAS_JSONLD-->', jsonLd)
  }
  if (ssrRootHtml !== undefined) {
    next = next.replace('<!--AISAAS_SSR_ROOT-->', () => ssrRootHtml)
  }
  return next
}

app.use('*', createUtf8StaticTextMiddleware())

app.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('X-Frame-Options', 'DENY')
  if (isSandboxNoindex(c)) {
    c.header('X-Robots-Tag', 'noindex, nofollow')
  }
  if ((c.res.headers.get('content-type') || '').includes('text/html')) {
    c.header('Content-Security-Policy', DEFAULT_HTML_CSP)
  }
})

app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301))

app.get('/robots.txt', async (c) => {
  if (isSandboxNoindex(c)) {
    return c.text('User-agent: *\\nDisallow: /\\n', 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
    })
  }
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw)
  }
  return c.text('User-agent: *\\nAllow: /\\n')
})

app.get('/api/health', (c) => {
  return c.json({
    ok: true,
    service: ${JSON.stringify(meta.slug)},
    env: c.env?.ENVIRONMENT ?? 'local',
    noindex: isSandboxNoindex(c),
    timestamp: new Date().toISOString(),
  })
})

app.all('*', async (c) => {
  const pathname = new URL(c.req.url).pathname
  if (/^\\/spa-shell\\.html\\/?$/i.test(pathname)) {
    return c.text('Not Found', 404, { 'X-Robots-Tag': 'noindex, nofollow' })
  }
  if (c.env?.ASSETS) {
    const assetRes = await c.env.ASSETS.fetch(c.req.raw)
    if (c.req.method === 'GET' && (assetRes.headers.get('content-type') || '').includes('text/html')) {
      const enriched = enrichHtmlForRoute(await assetRes.text(), pathname, isSandboxNoindex(c))
      const headers = new Headers(assetRes.headers)
      headers.delete('content-length')
      headers.set('content-type', 'text/html; charset=utf-8')
      return new Response(enriched, { status: assetRes.status, headers })
    }
    return new Response(assetRes.body, assetRes)
  }
  return c.text('Not Found', 404)
})

export default app
`

  const minimalWranglerJsonc = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "${meta.slug}",
  "main": "server/index.ts",
  "compatibility_date": "2026-01-15",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS",
    "html_handling": "none",
    "not_found_handling": "single-page-application",
    "run_worker_first": true
  },
  "vars": {
    "ENVIRONMENT": "local",
    "ROBOTS_NOINDEX": "true"
  },
  "env": {
    "sandbox": {
      "name": "${meta.slug}-sandbox",
      // Optional same-account enterprise optimization:
      // "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],
      "vars": {
        "ENVIRONMENT": "sandbox",
        "ROBOTS_NOINDEX": "true",
        "AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"
      }
    },
    "production": {
      "name": "${meta.slug}-production",
      // Optional same-account enterprise optimization:
      // "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],
      "vars": {
        "ENVIRONMENT": "production",
        "ROBOTS_NOINDEX": "false",
        "AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"
      }
    }
  }
}
`

  const minimalViteConfig = `import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const apiOrigin = process.env.API_ORIGIN || 'http://127.0.0.1:8787'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 4321,
    proxy: {
      '/api': { target: apiOrigin, changeOrigin: true },
      '/e': { target: apiOrigin, changeOrigin: true },
    },
  },
})
`

  const minimalDevScript = `import { spawnSync } from 'node:child_process'
const port = process.env.PORT || '4321'
const ip = process.env.HOST || '127.0.0.1'
const childEnv = { ...process.env, CI: '1' }
delete childEnv.CLOUDFLARE_API_TOKEN
for (const [bin, ...args] of [
  ['vite', 'build'],
  ['wrangler', 'dev', '--local', '--port', port, '--ip', ip, '--inspector-port', '0'],
]) {
  const result = spawnSync(bin, args, { stdio: 'inherit', env: childEnv })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
`

  const minimalTsConfig = `{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["web/src", "server", "shared", "tests", "aisaas.config.ts", "vite.config.ts"]
}
`

  const minimalAisaasConfig = `export const aisaasConfig = {
  projectId: ${JSON.stringify(meta.slug)},
  name: ${JSON.stringify(meta.appName)},
  template: 'tool-first',
  minimal: true,
  domains: {
    local: 'http://localhost:4321',
    sandbox: ${JSON.stringify(`https://${meta.sandboxDomain}`)},
    production: ${JSON.stringify(`https://${meta.domain}`)},
  },
  channels: ['web'],
  capabilities: ['seo'],
  plugins: [],
} as const

export default aisaasConfig
`

  const minimalProfileYaml = `project_id: ${meta.slug}
name: ${formatYamlScalar(meta.appName)}
template: tool-first
minimal: true
capabilities: [seo]
primary_goal: "Deliver a fast, clean Cloudflare Worker + React/Vite site with strong SEO/GEO foundations."
autonomy:
  level: A2
  pull_interval_seconds: 120
  daily_budget_usd: 15
  auto_release_allowlist:
    enabled: false
    paths: []
    require_independent_verify: true
    allow_schema_migrations: false
funnels:
  - id: core_site
    name: "Core Site Engagement Funnel"
    events: [page_view, page_engaged]
guardrails:
  - zero_login_wall_public_entry
  - faq_jsonld_exact_parity
  - zero_cross_env_resource_mixing
rollback:
  strategy: code_only
  require_health_check: true
`

  const minimalJourneyYaml = `id: core-site-journey
title: "Public visitor loads the entry page with core content and SEO metadata"
graph_node_ids: [page:/]
steps:
  - action: visit
    path: /
    expect:
      status: 200
      h1_count: 1
      ssr_words_min: 60
`

  const minimalTrackingTs = `import { z } from 'zod'

export interface TrackingEventDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  source: 'client' | 'server' | 'both'
  passive: boolean
  properties: T
  destinations: ReadonlyArray<'first_party' | 'ga4'>
}

export function defineTracking<
  TEvents extends Record<string, TrackingEventDef>,
>(config: { events: TEvents }) {
  return config
}

export const tracking = defineTracking({
  events: {
    page_view: {
      source: 'client',
      passive: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    page_engaged: {
      source: 'client',
      passive: false,
      properties: z.object({
        trigger: z.enum(['scroll', 'tap', 'key', 'time']),
      }),
      destinations: ['first_party'],
    },
  },
})

export type TrackingEventName = keyof typeof tracking.events

export const ALLOWED_TRACKING_EVENTS = new Set<string>(
  Object.keys(tracking.events),
)
`

  const minimalSiteHeader = `export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/85 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1280px] items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <a
          href="/"
          className="inline-flex items-center gap-2 text-base font-bold tracking-tight text-slate-950 no-underline"
        >
          <img src="/favicon.svg" alt="" width={24} height={24} className="block rounded-md" />
          <span>{${JSON.stringify(meta.appName)}}</span>
        </a>
        <nav className="inline-flex items-center gap-5" aria-label="Primary navigation">
          <a href="/" className="text-sm font-medium text-slate-600 no-underline hover:text-slate-950">
            Home
          </a>
          <a href="#faq" className="text-sm font-medium text-slate-600 no-underline hover:text-slate-950">
            FAQ
          </a>
        </nav>
      </div>
    </header>
  )
}
`

  const minimalHomePage = `import { AnswerCard } from '../components/AnswerCard'
import { ComparisonTable } from '../components/ComparisonTable'
import { FaqAccordion } from '../components/FaqAccordion'
import { RelatedLinks } from '../components/RelatedLinks'
import { ResultSpacer } from '../components/ResultSpacer'
import {
  ANSWER_CARD,
  COMPARISON_COLUMNS,
  COMPARISON_ROWS,
  FAQ_ITEMS,
  LANDING_META,
  RELATED_LINKS,
} from '../data/landing'

export function HomePage() {
  return (
    <article>
      <header className="mb-6">
        <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-slate-950 sm:text-5xl">
          {${JSON.stringify(meta.appName)}}
        </h1>
        <p className="m-0 text-base text-slate-600 sm:text-lg">{LANDING_META.description}</p>
      </header>

      <ResultSpacer id="main-output" minHeight="120px" label="Primary output area">
        <p className="m-0 text-sm text-slate-600">
          Fast, login-free Cloudflare Worker + React/Vite starter ready for your content or tool.
        </p>
      </ResultSpacer>

      <AnswerCard
        heading={ANSWER_CARD.heading}
        summary={ANSWER_CARD.summary}
        highlights={ANSWER_CARD.highlights}
      />

      <ComparisonTable
        heading="Overview"
        caption="Key capabilities at a glance."
        columns={COMPARISON_COLUMNS}
        rows={COMPARISON_ROWS}
      />

      <FaqAccordion heading="Frequently Asked Questions" items={FAQ_ITEMS} />

      <RelatedLinks heading="Explore More" links={RELATED_LINKS} />
    </article>
  )
}
`

  const minimalAppTsx = `import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'
import { HomePage } from './pages/HomePage'

export function App() {
  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-8 sm:px-6">
        <HomePage />
      </main>
      <SiteFooter />
    </div>
  )
}
`

  const minimalTestTs = `import { describe, expect, it } from 'vitest'
import app from '../server/index.js'

describe(${JSON.stringify(`${meta.slug} minimal worker`)}, () => {
  it('returns healthy JSON and security headers on /api/health', async () => {
    const res = await app.request('http://localhost/api/health')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const body = (await res.json()) as { ok: boolean; service: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe(${JSON.stringify(meta.slug)})
  })
})
`

  const minimalEntryServerTsx = `import { StrictMode } from 'react'
import { renderToString } from 'react-dom/server'
import { App } from './App'

export const PRERENDER_ROUTES = ['/'] as const

export function render(): string {
  return renderToString(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
`

  writeFileSync(resolve(targetDir, 'server', 'index.ts'), minimalServerIndex, 'utf8')
  writeFileSync(resolve(targetDir, 'wrangler.jsonc'), minimalWranglerJsonc, 'utf8')
  writeFileSync(resolve(targetDir, 'vite.config.ts'), minimalViteConfig, 'utf8')
  writeFileSync(resolve(targetDir, 'scripts', 'dev.mjs'), minimalDevScript, 'utf8')
  writeFileSync(resolve(targetDir, 'tsconfig.json'), minimalTsConfig, 'utf8')
  writeFileSync(resolve(targetDir, 'aisaas.config.ts'), minimalAisaasConfig, 'utf8')
  writeFileSync(resolve(targetDir, '.aisaas', 'profile.yaml'), minimalProfileYaml, 'utf8')
  mkdirSync(resolve(targetDir, '.aisaas', 'journeys'), { recursive: true })
  writeFileSync(resolve(targetDir, '.aisaas', 'journeys', 'core-tool.yaml'), minimalJourneyYaml, 'utf8')
  writeFileSync(resolve(targetDir, 'shared', 'tracking.ts'), minimalTrackingTs, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'components', 'SiteHeader.tsx'), minimalSiteHeader, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'pages', 'HomePage.tsx'), minimalHomePage, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'App.tsx'), minimalAppTsx, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'entry-server.tsx'), minimalEntryServerTsx, 'utf8')
  writeFileSync(resolve(targetDir, 'tests', 'tool.test.ts'), minimalTestTs, 'utf8')

  // Minimal keeps a strict CSP (style-src/font-src 'self'), so drop the external Google Fonts
  // links; globals.css font stacks already fall back to system fonts.
  const indexHtmlPath = resolve(targetDir, 'index.html')
  if (existsSync(indexHtmlPath)) {
    const html = readFileSync(indexHtmlPath, 'utf8')
    writeFileSync(
      indexHtmlPath,
      html.replace(/[ \t]*<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>\r?\n?/g, ''),
      'utf8',
    )
  }

  return createdFiles.filter((rel) => existsSync(resolve(targetDir, rel)))
}

function applyInitThemePreset(targetDir: string, presetId: InitThemePresetId): void {
  const theme = INIT_THEME_PRESETS[presetId]
  const cssPath = resolve(targetDir, 'web', 'src', 'styles', 'globals.css')
  if (existsSync(cssPath)) {
    let css = readFileSync(cssPath, 'utf8')
    const replacements: Array<[string, string]> = [
      ['--canvas', theme.canvas],
      ['--surface', theme.surface],
      ['--chrome', theme.chrome],
      ['--border', theme.border],
      ['--border-strong', theme.borderStrong],
      ['--fg', theme.fg],
      ['--fg-secondary', theme.fgSecondary],
      ['--muted', theme.muted],
      ['--primary', theme.primary],
      ['--primary-hover', theme.primaryHover],
      ['--primary-fg', theme.primaryFg],
    ]
    let matchedAny = false
    for (const [token, val] of replacements) {
      const re = new RegExp(`(${token}\\s*:\\s*)[^;]+;`)
      if (re.test(css)) {
        css = css.replace(re, `$1${val};`)
        matchedAny = true
      }
    }
    if (!matchedAny) {
      const tokenBlock = `:root {\n  --canvas: ${theme.canvas};\n  --surface: ${theme.surface};\n  --chrome: ${theme.chrome};\n  --border: ${theme.border};\n  --border-strong: ${theme.borderStrong};\n  --fg: ${theme.fg};\n  --fg-secondary: ${theme.fgSecondary};\n  --muted: ${theme.muted};\n  --primary: ${theme.primary};\n  --primary-hover: ${theme.primaryHover};\n  --primary-fg: ${theme.primaryFg};\n}\n\n`
      css = css.replace('@import "tailwindcss";\n', `@import "tailwindcss";\n\n${tokenBlock}`)
    }
    writeFileSync(cssPath, css, 'utf8')
  }
  const indexPath = resolve(targetDir, 'index.html')
  if (existsSync(indexPath)) {
    let html = readFileSync(indexPath, 'utf8')
    html = html
      .replace(/--ssr-bg:[^;}"']+/g, `--ssr-bg:${theme.canvas}`)
      .replace(/--ssr-fg:[^;}"']+/g, `--ssr-fg:${theme.fg}`)
      .replace(/--ssr-muted:[^;}"']+/g, `--ssr-muted:${theme.muted}`)
      .replace(/--ssr-border:[^;}"']+/g, `--ssr-border:${theme.border}`)
      .replace(/--ssr-primary:[^;}"']+/g, `--ssr-primary:${theme.primary}`)
      .replace(/--ssr-primary-fg:[^;}"']+/g, `--ssr-primary-fg:${theme.primaryFg}`)
    writeFileSync(indexPath, html, 'utf8')
  }
}

function parseInitWithFlag(raw?: string): {
  enableExtractors: boolean
  extractorModules: ExtractorModule[]
  extraCapabilities: AppCapability[]
} {
  if (raw === undefined) {
    return { enableExtractors: false, extractorModules: [], extraCapabilities: [] }
  }
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
  if (tokens.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_WITH_OPTION',
      category: 'args',
      reason: `--with cannot be empty. Pass "extractors", extractor modules (${EXTRACTOR_MODULES.join(', ')}), or capabilities (${APP_CAPABILITIES.join(', ')}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let hasExtractorAlias = false
  const selectedModules: ExtractorModule[] = []
  const extraCapabilities: AppCapability[] = []
  const invalid: string[] = []

  for (const token of tokens) {
    if (EXTRACTOR_CAPABILITY_ALIASES.has(token)) {
      hasExtractorAlias = true
    } else if (EXTRACTOR_MODULES.includes(token as ExtractorModule)) {
      selectedModules.push(token as ExtractorModule)
    } else if (APP_CAPABILITIES.includes(token as AppCapability)) {
      extraCapabilities.push(token as AppCapability)
    } else {
      invalid.push(token)
    }
  }

  if (invalid.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_WITH_OPTION',
      category: 'args',
      reason: `Unknown --with option(s): ${invalid.join(', ')}. Allowed: extractors, ${EXTRACTOR_MODULES.join(', ')}, ${APP_CAPABILITIES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const enableExtractors = hasExtractorAlias || selectedModules.length > 0
  const extractorModules: ExtractorModule[] = enableExtractors
    ? selectedModules.length > 0
      ? Array.from(new Set(selectedModules))
      : [...EXTRACTOR_MODULES]
    : []

  return {
    enableExtractors,
    extractorModules,
    extraCapabilities: Array.from(new Set(extraCapabilities)),
  }
}

export function handleProjectInit(ctx: CommandContext): CommandResult {
  const appName = ctx.positionals[0] ?? getStringFlag(ctx.flags, 'name')
  if (!appName) {
    throw new CliExecutionError({
      code: 'MISSING_APP_NAME',
      category: 'args',
      reason: 'project init requires a project <name>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project init my-tool --template tool-first --dir ./my-tool',
    })
  }

  const templateName = getStringFlag(ctx.flags, 'template') ?? 'tool-first'
  const minimal = getBooleanFlag(ctx.flags, 'minimal')
  const force = getBooleanFlag(ctx.flags, 'force')
  if (/[/\\]/.test(appName) || appName.includes('..') || !/[a-zA-Z0-9]/.test(appName)) {
    throw new CliExecutionError({
      code: 'INVALID_APP_NAME',
      category: 'args',
      reason: `Invalid project name "${appName}". Use letters, numbers, spaces, or hyphens (no path separators).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const slug = toSlug(appName)
  const rawDomain = getStringFlag(ctx.flags, 'domain')
  const domain = (rawDomain ? sanitizeDomain(rawDomain) : '') || `${slug}.example.com`
  const rawSandboxDomain = getStringFlag(ctx.flags, 'sandbox-domain')
  const sandboxDomain =
    (rawSandboxDomain ? sanitizeDomain(rawSandboxDomain) : '') || deriveSandboxDomain(domain)
  const targetDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? slug)
  const templateDir = resolve(resolveTemplatesDir(), templateName)
  const withPlan = parseInitWithFlag(getStringFlag(ctx.flags, 'with'))

  if (!existsSync(templateDir)) {
    throw new CliExecutionError({
      code: 'TEMPLATE_NOT_FOUND',
      category: 'args',
      reason: `Template "${templateName}" not found at ${templateDir}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (!ctx.dryRun && !force && existsSync(targetDir)) {
    const existingEntries = readdirSync(targetDir).filter(
      (entry) => entry !== '.git' && entry !== '.DS_Store',
    )
    if (existingEntries.length > 0) {
      throw new CliExecutionError({
        code: 'TARGET_DIR_NOT_EMPTY',
        category: 'contract',
        reason: `Target directory "${targetDir}" already exists and is not empty (${existingEntries.length} item(s)).`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        hint: `Pass --force to overwrite existing files in "${targetDir}", or choose an empty --dir.`,
      })
    }
  }

  if (ctx.dryRun) {
    const dryGitInitialized = existsSync(join(targetDir, '.git'))
    const dryNotices = dryGitInitialized
      ? []
      : [
          `Git repository is not initialized in ${targetDir}. Run \`git init && git add -A && git commit -m "init"\` before \`aisaaskit project deploy plan\` to avoid NO_GIT_HEAD.`,
        ]
    return okResult(
      APP_INIT_SPEC.id,
      {
        dry_run: true,
        project_id: slug,
        app_name: appName,
        template: templateName,
        ...(minimal ? { minimal: true } : {}),
        dir: targetDir,
        domain,
        sandbox_domain: sandboxDomain,
        git_initialized: dryGitInitialized,
        ...(!dryGitInitialized
          ? { git_init_command: 'git init && git add -A && git commit -m "init"' }
          : {}),
        ...(withPlan.enableExtractors
          ? {
              with_extractors: {
                modules: withPlan.extractorModules,
                routes_scaffolded: withPlan.extractorModules.map((m) => `/api/extract/${m}`),
                env_vars_required: collectRequiredExtractorEnvVars(withPlan.extractorModules),
              },
            }
          : {}),
        ...(withPlan.extraCapabilities.includes('extension')
          ? {
              with_extension: {
                extension_dir: 'extension',
                manifest_path: 'extension/manifest.json',
                manifest_version: 3,
              },
            }
          : {}),
      },
      { notices: dryNotices },
    )
  }

  let createdFiles: string[] = []
  const replacements: Record<string, string> = {
    '{{APP_NAME}}': appName,
    '{{APP_SLUG}}': slug,
    'https://sandbox.{{DOMAIN}}': `https://${sandboxDomain}`,
    '{{SANDBOX_DOMAIN}}': sandboxDomain,
    '{{DOMAIN}}': domain,
  }
  copyTemplateDir(templateDir, targetDir, replacements, createdFiles, targetDir)

  // Wrangler v4 does not inherit top-level triggers.crons into named env blocks.
  // Propagate any template top-level crons into declared env.sandbox / env.production blocks.
  ensureWranglerTriggersCronsInProject(targetDir, { onlyPropagateTopLevel: true })

  // Replace scaffold placeholder OG SVG with a branded 1200x630 SVG in the newly initialized app
  // so fresh projects immediately satisfy the seo.no_placeholder_og static guard.
  const scaffoldIndexHtmlPath = resolve(targetDir, 'index.html')
  const scaffoldPlaceholderPath = resolve(targetDir, 'public', 'preview-placeholder.svg')
  if (existsSync(scaffoldIndexHtmlPath)) {
    const indexHtmlRaw = readFileSync(scaffoldIndexHtmlPath, 'utf8')
    if (/\/preview-placeholder\.svg\b/i.test(indexHtmlRaw)) {
      const xmlEsc = (val: string) =>
        val
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;')
      const brandedOgSvg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${xmlEsc(appName)}">`,
        '  <rect width="1200" height="630" fill="#0f172a" />',
        '  <rect x="48" y="48" width="1104" height="534" rx="24" fill="#1e293b" stroke="#334155" stroke-width="2" />',
        `  <text x="96" y="290" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="64" font-weight="700">${xmlEsc(appName)}</text>`,
        `  <text x="96" y="365" fill="#94a3b8" font-family="system-ui, -apple-system, sans-serif" font-size="30">${xmlEsc(domain)}</text>`,
        '</svg>',
        '',
      ].join('\n')
      mkdirSync(resolve(targetDir, 'public'), { recursive: true })
      writeFileSync(resolve(targetDir, 'public', 'og-image.svg'), brandedOgSvg, 'utf8')
      writeFileSync(
        scaffoldIndexHtmlPath,
        indexHtmlRaw.replace(/\/preview-placeholder\.svg\b/gi, '/og-image.svg'),
        'utf8',
      )
      if (existsSync(scaffoldPlaceholderPath)) {
        rmSync(scaffoldPlaceholderPath, { force: true })
      }
      createdFiles = createdFiles.filter((f) => f !== 'public/preview-placeholder.svg')
      if (!createdFiles.includes('public/og-image.svg')) {
        createdFiles.push('public/og-image.svg')
      }
    }
  }

  const themeRaw = getStringFlag(ctx.flags, 'theme')?.trim().toLowerCase()
  let themePreset: InitThemePresetId | undefined
  if (themeRaw) {
    if (!(themeRaw in INIT_THEME_PRESETS)) {
      throw new CliExecutionError({
        code: 'INVALID_THEME',
        category: 'args',
        reason: `Unknown --theme "${themeRaw}". Expected one of: ${Object.keys(INIT_THEME_PRESETS).join(', ')}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    themePreset = themeRaw as InitThemePresetId
  }

  if (minimal && templateName === 'tool-first') {
    createdFiles = applyToolFirstMinimalPrune(
      targetDir,
      { appName, slug, domain, sandboxDomain },
      createdFiles,
    )
  }

  if (themePreset) {
    applyInitThemePreset(targetDir, themePreset)
  }

  let extractorResult: AddExtractorCapabilityResult | undefined
  if (withPlan.enableExtractors) {
    extractorResult = addExtractorCapability(targetDir, {
      modules: withPlan.extractorModules,
      dryRun: false,
    })
    for (const f of extractorResult.files_written) {
      if (!createdFiles.includes(f)) createdFiles.push(f)
    }
  }

  if (withPlan.extraCapabilities.length > 0) {
    const configPath = resolve(targetDir, 'aisaas.config.ts')
    const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
    const requested = withPlan.extraCapabilities.includes('billing')
      ? Array.from(new Set<AppCapability>(['auth', ...withPlan.extraCapabilities]))
      : withPlan.extraCapabilities
    if (existsSync(configPath)) {
      let nextCfg = readFileSync(configPath, 'utf8')
      for (const cap of requested) {
        nextCfg = updateConfigCapabilities(nextCfg, cap).next
      }
      writeFileSync(configPath, nextCfg, 'utf8')
    }
    if (existsSync(profilePath)) {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      const existingCaps = Array.isArray(profile.capabilities)
        ? profile.capabilities.map(String)
        : []
      profile.capabilities = Array.from(new Set([...existingCaps, ...requested]))
      writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
    }
    if (requested.includes('ml')) {
      for (const f of scaffoldMlWorkspace(targetDir, false)) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
    if (requested.includes('agent')) {
      const agentRes = addAgentCapability(targetDir, { withSandbox: false, dryRun: false })
      for (const f of agentRes.files_written) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
    if (requested.includes('credits')) {
      const creditsRes = addCreditsCapability(targetDir, { dryRun: false })
      for (const f of creditsRes.files_written) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
    if (requested.includes('email')) {
      const emailRes = addEmailCapability(targetDir, { dryRun: false })
      for (const f of emailRes.files_written) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
    if (requested.includes('mcp-server')) {
      const mcpRes = addMcpServerCapability(targetDir, { dryRun: false })
      for (const f of mcpRes.files_written) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
    if (requested.includes('extension')) {
      const extRes = addExtensionCapability(targetDir, { dryRun: false })
      for (const f of extRes.files_written) {
        if (!createdFiles.includes(f)) createdFiles.push(f)
      }
    }
  }

  // Keep scaffolded @aisaaskit/core and @aisaaskit/kit dependencies aligned with current policy recommended lines
  const initPkgPath = resolve(targetDir, 'package.json')
  if (existsSync(initPkgPath)) {
    try {
      const pkgJson = JSON.parse(readFileSync(initPkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
      }
      let pkgChanged = false
      for (const pkgName of ['@aisaaskit/core', '@aisaaskit/kit'] as const) {
        const recVer = DEFAULT_SDK_VERSION_POLICY.packages[pkgName].recommended
        const curVer = pkgJson.dependencies?.[pkgName]
        if (curVer && !curVer.startsWith('workspace:') && compareSemver(curVer, recVer) < 0) {
          pkgJson.dependencies![pkgName] = `^${recVer}`
          pkgChanged = true
        }
      }
      if (pkgChanged) {
        writeFileSync(initPkgPath, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8')
      }
    } catch {
      // leave package.json untouched if non-standard
    }
  }

  // Ensure .gitignore ignores .aisaas runtime state while keeping .aisaas/profile.yaml tracked
  const initGitignore = ensureAisaasRuntimeGitignore(targetDir)
  if (initGitignore.changed && !createdFiles.includes('.gitignore')) {
    createdFiles.push('.gitignore')
  }

  // Compile initial AppGraph and persist to .aisaas/graph.json
  const graph = compileAppGraph(targetDir)
  const graphPath = resolve(targetDir, '.aisaas', 'graph.json')
  mkdirSync(resolve(targetDir, '.aisaas'), { recursive: true })
  writeFileSync(graphPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
  createdFiles.push('.aisaas/graph.json')

  // Stamp deterministic aisaas.lock with template + graph digest
  const lockDigest = createHash('sha256')
    .update(`${CLI_VERSION}:${templateName}:${graph.graph_digest}`)
    .digest('hex')
  const lockContent =
    stringifyYaml({
      lock_version: 1,
      cli_version: CLI_VERSION,
      sdk_version: CLI_VERSION,
      cli_api: CLI_API_VERSION,
      template: templateName,
      project_id: slug,
      graph_digest: graph.graph_digest,
      integrity: lockDigest,
      plugins: {},
      skills: {},
    }) + '\n'
  writeFileSync(resolve(targetDir, 'aisaas.lock'), lockContent, 'utf8')

  const gitInitialized = existsSync(join(targetDir, '.git'))
  const initNotices = gitInitialized
    ? []
    : [
        `Git repository is not initialized in ${targetDir}. Run \`git init && git add -A && git commit -m "init"\` before \`aisaaskit project deploy plan\` to avoid NO_GIT_HEAD.`,
      ]

  const uniqueFiles = Array.from(new Set(createdFiles)).sort()

  // Ordered cold-start prerequisites, kept separate from `next_steps` (aisaaskit commands only).
  const initPkgDevDeps = (() => {
    try {
      const pkg = JSON.parse(readFileSync(resolve(targetDir, 'package.json'), 'utf8')) as {
        devDependencies?: Record<string, string>
      }
      return pkg.devDependencies ?? {}
    } catch {
      return {} as Record<string, string>
    }
  })()
  const quotedTargetDir = /[\s"'`$\\!&|;()<>]/.test(targetDir)
    ? `'${targetDir.replace(/'/g, "'\\''")}'`
    : targetDir
  const setupSteps = [
    ...(initPkgDevDeps.wrangler
      ? [
          {
            id: 'dependencies',
            command: `cd ${quotedTargetDir} && pnpm install`,
            required_for: 'local wrangler binary used by project build, project qa smoke/walkthrough --serve and project qa billing (WRANGLER_NOT_FOUND otherwise)',
            satisfied: existsSync(resolve(targetDir, 'node_modules', '.bin', 'wrangler')),
          },
        ]
      : []),
    ...(initPkgDevDeps.playwright
      ? [
          {
            id: 'browser',
            command: `cd ${quotedTargetDir} && pnpm exec playwright install chromium`,
            required_for: 'project qa walkthrough --browser (skip if CHROME_BIN or PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH points to a local Chromium)',
            satisfied: Boolean(
              process.env.CHROME_BIN || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
            ),
          },
        ]
      : []),
    {
      id: 'git',
      command: `cd ${quotedTargetDir} && git init && git add -A && git commit -m "init"`,
      required_for: 'project deploy plan (NO_GIT_HEAD otherwise)',
      satisfied: gitInitialized,
    },
  ]
  const hasBillingCapability =
    !minimal &&
    templateName === 'tool-first' &&
    existsSync(resolve(targetDir, 'server', 'commerce.ts'))
  const verificationOrder = [
    { id: 'typecheck', command: `cd ${quotedTargetDir} && pnpm run typecheck`, category: 'local' },
    { id: 'unit_tests', command: `cd ${quotedTargetDir} && pnpm test`, category: 'local' },
    {
      id: 'build',
      command: `aisaaskit project build --dir ${quotedTargetDir} --json`,
      category: 'local',
    },
    {
      id: 'verify',
      command: `aisaaskit project verify --dir ${quotedTargetDir} --json`,
      category: 'local',
    },
    {
      id: 'smoke',
      command: `aisaaskit project qa smoke --dir ${quotedTargetDir} --serve --all-pages --json`,
      category: 'local_runtime',
    },
    {
      id: 'walkthrough',
      command: `aisaaskit project qa walkthrough --dir ${quotedTargetDir} --serve --browser --all-pages --json`,
      category: 'browser',
    },
    ...(hasBillingCapability
      ? [
          {
            id: 'billing',
            command: `aisaaskit project qa billing --dir ${quotedTargetDir} --json`,
            category: 'local_runtime',
          },
        ]
      : []),
  ]
  return okResult(
    APP_INIT_SPEC.id,
    {
      project_id: slug,
      app_name: appName,
      template: templateName,
      ...(themePreset ? { theme: themePreset } : {}),
      ...(minimal ? { minimal: true } : {}),
      dir: targetDir,
      domain,
      sandbox_domain: sandboxDomain,
      git_initialized: gitInitialized,
      ...(!gitInitialized
        ? { git_init_command: 'git init && git add -A && git commit -m "init"' }
        : {}),
      files_created: uniqueFiles.length,
      files: uniqueFiles,
      graph_digest: graph.graph_digest,
      ...(extractorResult ? { extractors: extractorResult } : {}),
      setup_steps: setupSteps,
      verification_order: verificationOrder,
      next_steps: [
        `aisaaskit project link --project ${slug} --dir ${quotedTargetDir} --json`,
        `aisaaskit project qa walkthrough --dir ${quotedTargetDir} --serve --browser --all-pages --json`,
      ],
    },
    { verdict: 'passed', notices: initNotices },
  )
}
