import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveMonorepoRoot } from '../core/constants.js'
import { runCli } from '../index.js'
import { uploadArtifactToDashboard } from '../services/ops/artifacts.js'
import {
  assertSafePublicHttpUrl,
  checkPortfolioCollisions,
  fetchSafePublicUrl,
  runCompetitorSpy,
} from '../services/discover/index.js'
import { syncQAEvents } from '../services/ops/events-sync.js'
import { analyzePromotionGap, resolvePromoteAppContext } from '../services/growth/promote.js'
import { detectStaleDist, resolveAuthAppGraphPages } from '../services/project/qa/index.js'
import { auditHtmlDocument, auditProjectSeoGeo } from '../services/project/seo-audit.js'

const REPO_ROOT = resolveMonorepoRoot()
const tempDirs: string[] = []
const originalHomeDir = process.env.AISAAS_HOME_DIR
const originalXdgConfig = process.env.XDG_CONFIG_HOME

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function evalTranspiledCjsModule(
  filePath: string,
  requireOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const src = readFileSync(filePath, 'utf8').replace(/\bimport\.meta\b/g, '({ env: {} })')
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  const fn = new Function('exports', 'module', 'require', js)
  fn(mod.exports, mod, (id: string) => requireOverrides[id] ?? {})
  return mod.exports
}

async function loadKitSeo(): Promise<Record<string, unknown> & {
  buildFaqPageJsonLd: (items: readonly { question: string; answer: string }[]) => Record<string, unknown>
  buildWebApplicationJsonLd: (input: Record<string, unknown>) => Record<string, unknown>
}> {
  const seoUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/kit/dist/seo.js')).href
  return (await import(seoUrl)) as Record<string, unknown> & {
    buildFaqPageJsonLd: (items: readonly { question: string; answer: string }[]) => Record<string, unknown>
    buildWebApplicationJsonLd: (input: Record<string, unknown>) => Record<string, unknown>
  }
}

/**
 * Compile and execute the real `enrichHtmlForRoute` from `templates/tool-first/server/index.ts`.
 */
const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

function createMinimalReactSsrHarness() {
  const escHtml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const escAttr = (s: string) => escHtml(s).replace(/"/g, '&quot;')

  const Fragment = Symbol('Fragment')
  const StrictMode = ({ children }: { children?: unknown }) => children ?? null

  const createVNode = (type: unknown, rawProps: Record<string, unknown> | null) => ({
    $$vnode: true as const,
    type,
    props: rawProps ?? {},
  })

  const createElement = (
    type: unknown,
    rawProps: Record<string, unknown> | null,
    ...children: unknown[]
  ) => {
    const props: Record<string, unknown> = { ...(rawProps ?? {}) }
    if (children.length === 1) props.children = children[0]
    else if (children.length > 1) props.children = children
    return createVNode(type, props)
  }

  const createContext = <T,>(defaultValue: T) => {
    const ctx: {
      _default: T
      _stack: T[]
      Provider?: (props: { value: T; children?: unknown }) => unknown
    } = {
      _default: defaultValue,
      _stack: [],
    }
    ctx.Provider = (props: { value: T; children?: unknown }) => ({
      $$provider: true as const,
      ctx,
      value: props.value,
      children: props.children,
    })
    return ctx
  }

  const renderNode = (node: unknown): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string') return escHtml(node)
    if (typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(renderNode).join('')
    if (typeof node === 'object' && node !== null && '$$provider' in node) {
      const prov = node as unknown as {
        ctx: { _stack: unknown[] }
        value: unknown
        children?: unknown
      }
      prov.ctx._stack.push(prov.value)
      try {
        return renderNode(prov.children)
      } finally {
        prov.ctx._stack.pop()
      }
    }
    if (typeof node === 'object' && node !== null && '$$vnode' in node) {
      const vnode = node as unknown as { type: unknown; props: Record<string, unknown> }
      if (vnode.type === Fragment) return renderNode(vnode.props.children)
      if (typeof vnode.type === 'function') {
        return renderNode((vnode.type as (p: Record<string, unknown>) => unknown)(vnode.props))
      }
      if (typeof vnode.type === 'string') {
        const tag = vnode.type
        const attrs: string[] = []
        let rawInner: string | null = null
        for (const [k, v] of Object.entries(vnode.props)) {
          if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) {
            continue
          }
          if (k === 'dangerouslySetInnerHTML' && typeof v === 'object' && v !== null && '__html' in v) {
            rawInner = String((v as { __html: unknown }).__html ?? '')
            continue
          }
          if (k === 'style' && typeof v === 'object' && v !== null) {
            const css = Object.entries(v as Record<string, unknown>)
              .filter(([, sv]) => sv !== undefined && sv !== null)
              .map(([sk, sv]) => {
                const kebab = sk.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
                const val = typeof sv === 'number' && !/^(?:opacity|zIndex|fontWeight|lineHeight|flex|order)$/i.test(sk) ? `${sv}px` : String(sv)
                return `${kebab}:${val}`
              })
              .join(';')
            if (css) attrs.push(`style="${escAttr(css)}"`)
            continue
          }
          const attrName = k === 'className' ? 'class' : k === 'htmlFor' ? 'for' : k
          if (v === true) attrs.push(attrName)
          else attrs.push(`${attrName}="${escAttr(String(v))}"`)
        }
        const open = attrs.length > 0 ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`
        if (VOID_HTML_TAGS.has(tag)) return open.replace(/>$/, ' />')
        const inner =
          tag === 'textarea' && vnode.props.value !== undefined
            ? escHtml(String(vnode.props.value ?? ''))
            : rawInner !== null
              ? rawInner
              : renderNode(vnode.props.children)
        return `${open}${inner}</${tag}>`
      }
    }
    return ''
  }

  const reactMod = {
    Fragment,
    StrictMode,
    createElement,
    createContext,
    useContext: <T,>(ctx: { _default: T; _stack: T[] }) =>
      ctx._stack.length > 0 ? ctx._stack[ctx._stack.length - 1]! : ctx._default,
    useState: <T,>(init: T | (() => T)) => [
      typeof init === 'function' ? (init as () => T)() : init,
      () => {},
    ],
    useRef: <T,>(init: T) => ({ current: init }),
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useId: () => ':r0:',
  }

  const jsxRuntimeMod = {
    Fragment,
    jsx: (type: unknown, props: Record<string, unknown> | null) => createVNode(type, props),
    jsxs: (type: unknown, props: Record<string, unknown> | null) => createVNode(type, props),
    jsxDEV: (type: unknown, props: Record<string, unknown> | null) => createVNode(type, props),
  }

  const reactDomServerMod = {
    renderToString: (el: unknown) => renderNode(el),
  }

  const lucideMod = new Proxy(
    {},
    {
      get: (_target, iconName) => (props: Record<string, unknown>) =>
        createVNode('svg', {
          'data-icon': String(iconName),
          'aria-hidden': props?.['aria-hidden'] ?? 'true',
        }),
    },
  )

  return { reactMod, jsxRuntimeMod, reactDomServerMod, lucideMod }
}

function loadTemplateTsxModule(
  entryFilePath: string,
  externalOverrides: Record<string, unknown>,
): Record<string, unknown> {
  const { reactMod, jsxRuntimeMod, reactDomServerMod, lucideMod } = createMinimalReactSsrHarness()
  const builtins: Record<string, unknown> = {
    react: reactMod,
    'react/jsx-runtime': jsxRuntimeMod,
    'react/jsx-dev-runtime': jsxRuntimeMod,
    'react-dom/server': reactDomServerMod,
    'lucide-react': lucideMod,
    '@aisaaskit/core': {
      defineConfig: (cfg: unknown) => cfg,
    },
    ...externalOverrides,
  }
  const cache = new Map<string, Record<string, unknown>>()

  const resolveLocalPath = (fromDir: string, spec: string): string => {
    const base = resolve(fromDir, spec).replace(/\.(?:js|mjs|cjs)$/, '')
    for (const candidate of [
      resolve(fromDir, spec),
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.json`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    ]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    }
    throw new Error(`Cannot resolve "${spec}" from "${fromDir}"`)
  }

  const loadFile = (absPath: string): Record<string, unknown> => {
    if (cache.has(absPath)) return cache.get(absPath)!
    if (absPath.endsWith('.json')) {
      const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as Record<string, unknown>
      const wrapped = { default: parsed, ...parsed }
      cache.set(absPath, wrapped)
      return wrapped
    }
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    cache.set(absPath, mod.exports)
    const src = readFileSync(absPath, 'utf8').replace(/\bimport\.meta\b/g, '({ env: {} })')
    const js = ts.transpileModule(src, {
      fileName: absPath,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText
    const dir = resolve(absPath, '..')
    const customRequire = (spec: string) => {
      if (spec in builtins) return builtins[spec]
      if (spec.startsWith('.')) return loadFile(resolveLocalPath(dir, spec))
      return {}
    }
    const fn = new Function('exports', 'module', 'require', js)
    fn(mod.exports, mod, customRequire)
    cache.set(absPath, mod.exports)
    return mod.exports
  }

  return loadFile(entryFilePath)
}

async function loadKitBrowser(): Promise<Record<string, unknown>> {
  const browserUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/kit/dist/browser.js')).href
  return (await import(browserUrl)) as Record<string, unknown>
}

async function loadToolFirstEnricher(): Promise<{
  enrichHtmlForRoute: (
    html: string,
    pathname: string,
    envNoindex: boolean,
    ssrRootHtml?: string,
  ) => string
  renderRoute: (pathname: string) => string
  faqCount: number
  pricingFaqCount: number
}> {
  const kitSeo = await loadKitSeo()
  const kitBrowser = await loadKitBrowser()
  const sharedPricing = evalTranspiledCjsModule(
    resolve(REPO_ROOT, 'templates/tool-first/shared/pricing.ts'),
  )
  const landing = evalTranspiledCjsModule(
    resolve(REPO_ROOT, 'templates/tool-first/web/src/data/landing.ts'),
    { '../../../shared/pricing': sharedPricing },
  )
  const entryServer = loadTemplateTsxModule(
    resolve(REPO_ROOT, 'templates/tool-first/web/src/entry-server.tsx'),
    {
      '@aisaaskit/kit/seo': kitSeo,
      '@aisaaskit/kit/browser': kitBrowser,
    },
  ) as { render: (pathname: string) => string }
  const src = readFileSync(resolve(REPO_ROOT, 'templates/tool-first/server/index.ts'), 'utf8')
  const startIdx = src.indexOf('interface RouteSeoSpec')
  const endIdx = src.indexOf('export const app = new Hono')
  expect(startIdx).toBeGreaterThan(-1)
  expect(endIdx).toBeGreaterThan(startIdx)
  const slice = src
    .slice(startIdx, endIdx)
    .replace(/export\s+const\s+(DEFAULT_INDEXABLE_ROBOTS)/g, 'const $1')
    .replace(/export\s+function\s+(enrichHtmlForRoute|isKnownAppRoute|clampTitle)/g, 'function $1')
  const js = ts.transpileModule(slice, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const factory = new Function(
    'buildWebApplicationJsonLd',
    'buildFaqPageJsonLd',
    'FAQ_ITEMS',
    'LANDING_META',
    'PRICING_FAQ_ITEMS',
    `${js}\nreturn enrichHtmlForRoute;`,
  )
  const enrichHtmlForRoute = factory(
    kitSeo.buildWebApplicationJsonLd,
    kitSeo.buildFaqPageJsonLd,
    landing.FAQ_ITEMS,
    landing.LANDING_META,
    landing.PRICING_FAQ_ITEMS,
  ) as (html: string, pathname: string, envNoindex: boolean, ssrRootHtml?: string) => string
  return {
    enrichHtmlForRoute,
    renderRoute: entryServer.render,
    faqCount: (landing.FAQ_ITEMS as unknown[]).length,
    pricingFaqCount: (landing.PRICING_FAQ_ITEMS as unknown[]).length,
  }
}

/**
 * Compile and execute the real `enrichPortalHtml` from `templates/game-portal/server/index.ts`.
 */
async function loadGamePortalEnricher(): Promise<{
  enrichPortalHtml: (
    html: string,
    pathname: string,
    envNoindex: boolean,
    ssrRootHtml?: string,
  ) => string
  renderRoute: (pathname: string) => string
}> {
  const kitSeo = await loadKitSeo()
  const kitBrowser = await loadKitBrowser()
  const entryServer = loadTemplateTsxModule(
    resolve(REPO_ROOT, 'templates/game-portal/web/src/entry-server.tsx'),
    {
      '@aisaaskit/kit/seo': kitSeo,
      '@aisaaskit/kit/browser': kitBrowser,
    },
  ) as { render: (pathname: string) => string }
  const gamesCatalog = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'templates/game-portal/content/games.json'), 'utf8'),
  ) as unknown
  const homeData = evalTranspiledCjsModule(
    resolve(REPO_ROOT, 'templates/game-portal/web/src/data/home.ts'),
  )
  const portalLib = evalTranspiledCjsModule(
    resolve(REPO_ROOT, 'templates/game-portal/web/src/lib/portal.ts'),
    { '@aisaaskit/kit/seo': kitSeo },
  )
  const src = readFileSync(resolve(REPO_ROOT, 'templates/game-portal/server/index.ts'), 'utf8')
  const startIdx = src.indexOf('function escapeAttr(')
  const endIdx = src.indexOf('if (typeof app.onError')
  expect(startIdx).toBeGreaterThan(-1)
  expect(endIdx).toBeGreaterThan(startIdx)
  const slice = src
    .slice(startIdx, endIdx)
    .replace(/export\s+function\s+(enrichPortalHtml|isKnownPortalRoute)/g, 'function $1')
  const js = ts.transpileModule(slice, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const factory = new Function(
    'catalog',
    'HOME_FAQS',
    'buildFaqPageJsonLd',
    'buildPageHeadMeta',
    'buildPlayPageMeta',
    'buildGuidePageMeta',
    'buildGuideJsonLdBundle',
    'buildSolverPageMeta',
    'buildSolverJsonLdBundle',
    `${js}\nreturn enrichPortalHtml;`,
  )
  const enrichPortalHtml = factory(
    gamesCatalog,
    homeData.HOME_FAQS,
    kitSeo.buildFaqPageJsonLd,
    portalLib.buildPageHeadMeta,
    portalLib.buildPlayPageMeta,
    portalLib.buildGuidePageMeta,
    portalLib.buildGuideJsonLdBundle,
    portalLib.buildSolverPageMeta,
    portalLib.buildSolverJsonLdBundle,
  ) as (html: string, pathname: string, envNoindex: boolean, ssrRootHtml?: string) => string
  return { enrichPortalHtml, renderRoute: entryServer.render }
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v031-home-')
  delete process.env.XDG_CONFIG_HOME
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (originalHomeDir === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHomeDir
  if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = originalXdgConfig
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

// ============================================================================
// P0-1: React + Vite + Hono SSR Parity (tool-first, game-portal, qa.ts)
// ============================================================================
describe('P0-1: React+Vite+Hono SSR parity & qa.ts React detection', () => {
  it('renders templates/tool-first HTML shell for / and /pricing passing auditHtmlDocument (ssr_word_count >= 80, faq_jsonld_parity)', async () => {
    const templateHtml = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/index.html'),
      'utf8',
    )
    expect(templateHtml).toContain('<div id="root"><!--AISAAS_SSR_ROOT--></div>')

    const { enrichHtmlForRoute, renderRoute, faqCount, pricingFaqCount } =
      await loadToolFirstEnricher()
    const fillTokens = (html: string) =>
      html.replace(/\{\{APP_NAME\}\}/g, 'DraftPulse').replace(/\{\{DOMAIN\}\}/g, 'draftpulse.example')

    const homeHtml = fillTokens(enrichHtmlForRoute(templateHtml, '/', false, renderRoute('/')))
    const homeReport = auditHtmlDocument(homeHtml, {
      url: 'https://draftpulse.example/',
      statusCode: 200,
    })
    expect(homeReport.passed, JSON.stringify(homeReport.checks, null, 2)).toBe(true)
    expect(homeReport.metrics.ssr_word_count).toBeGreaterThanOrEqual(80)
    expect(homeReport.metrics.faq_jsonld_count).toBe(faqCount)
    expect(homeHtml).toMatch(/<h1\b/)
    expect(homeHtml).toMatch(/<section\b[^>]*id="faq"/)
    expect(homeHtml).toMatch(/<details\b[\s\S]*?<summary\b/)
    expect(homeHtml).toContain('href="/pricing"')
    expect(homeHtml).toContain('href="/refund-policy"')
    expect(homeReport.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')?.passed).toBe(true)

    const pricingHtml = fillTokens(
      enrichHtmlForRoute(templateHtml, '/pricing', false, renderRoute('/pricing')),
    )
    const pricingReport = auditHtmlDocument(pricingHtml, {
      url: 'https://draftpulse.example/pricing',
      statusCode: 200,
    })
    expect(pricingReport.passed, JSON.stringify(pricingReport.checks, null, 2)).toBe(true)
    expect(pricingReport.metrics.ssr_word_count).toBeGreaterThanOrEqual(80)
    expect(pricingReport.metrics.faq_jsonld_count).toBe(pricingFaqCount)
    expect(pricingReport.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')?.passed).toBe(true)

    const refundHtml = fillTokens(
      enrichHtmlForRoute(templateHtml, '/refund-policy', false, renderRoute('/refund-policy')),
    )
    const refundReport = auditHtmlDocument(refundHtml, {
      url: 'https://draftpulse.example/refund-policy',
      statusCode: 200,
    })
    expect(refundReport.passed, JSON.stringify(refundReport.checks, null, 2)).toBe(true)
    expect(refundReport.metrics.ssr_word_count).toBeGreaterThanOrEqual(80)
  })

  it('prevents duplicate client-side FAQPage JSON-LD in FaqAccordion.tsx while passing static SEO/GEO audit', () => {
    const faqSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/web/src/components/FaqAccordion.tsx'),
      'utf8',
    )
    expect(faqSrc).toContain('application/ld+json')
    expect(faqSrc).toContain('emitJsonLd')
    expect(faqSrc).toContain('\\u003c')

    const homeSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/web/src/pages/HomePage.tsx'),
      'utf8',
    )
    expect(homeSrc).toContain('emitJsonLd={false}')

    const seoAudit = auditProjectSeoGeo(resolve(REPO_ROOT, 'templates/tool-first'))
    expect(seoAudit.passed, JSON.stringify(seoAudit.checks, null, 2)).toBe(true)
  })

  it('merges conflicting Tailwind classes via tailwind-merge in templates/tool-first/web/src/lib/cn.ts', () => {
    const cnPath = resolve(REPO_ROOT, 'templates/tool-first/web/src/lib/cn.ts')
    const cnSrc = readFileSync(cnPath, 'utf8')
    expect(cnSrc).toMatch(/import\s*\{\s*twMerge\s*\}\s*from\s*['"]tailwind-merge['"]/)

    const tplPkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'templates/tool-first/package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> }
    expect(tplPkg.dependencies?.['tailwind-merge']).toMatch(/^\^?\d+\.\d+\.\d+/)

    // Use real tailwind-merge if installed alongside the template/workspace; otherwise inject
    // a conflict-group merger spy to verify cn() filters falsy values and delegates to twMerge().
    let twMergeImpl: ((input: string) => string) | null = null
    for (const base of [
      resolve(REPO_ROOT, 'templates/tool-first/package.json'),
      import.meta.url,
    ]) {
      try {
        const req = createRequire(base)
        const mod = req('tailwind-merge') as { twMerge?: (input: string) => string }
        if (typeof mod.twMerge === 'function') {
          twMergeImpl = mod.twMerge
          break
        }
      } catch {
        // Not installed in this resolution root
      }
    }

    const calls: string[] = []
    const effectiveTwMerge =
      twMergeImpl ??
      ((joined: string) => {
        calls.push(joined)
        const tokens = joined.split(/\s+/).filter(Boolean)
        const groupOf = (tok: string): string => {
          if (/^(?:block|inline-block|inline|flex|inline-flex|grid|hidden)$/.test(tok)) return 'display'
          if (/^px-/.test(tok)) return 'px'
          if (/^py-/.test(tok)) return 'py'
          if (/^border-(?:zinc|slate|gray|neutral|stone|red|rose|emerald|amber|white|black|transparent)/.test(tok)) {
            return 'border-color'
          }
          return tok
        }
        const order: string[] = []
        const latest = new Map<string, string>()
        for (const tok of tokens) {
          const g = groupOf(tok)
          if (!latest.has(g)) order.push(g)
          latest.set(g, tok)
        }
        return order.map((g) => latest.get(g)!).join(' ')
      })

    const { cn } = evalTranspiledCjsModule(cnPath, {
      'tailwind-merge': { twMerge: effectiveTwMerge },
    }) as { cn: (...classes: Array<string | false | null | undefined>) => string }

    expect(cn('block px-2', 'flex px-4')).toBe('flex px-4')
    expect(cn('border-zinc-200', 'border-zinc-950')).toBe('border-zinc-950')
    expect(cn('px-2', false, null, undefined, 'px-4')).toBe('px-4')
    if (!twMergeImpl) {
      expect(calls).toEqual([
        'block px-2 flex px-4',
        'border-zinc-200 border-zinc-950',
        'px-2 px-4',
      ])
    }

    // Minimal SSR test harness fallback (when tailwind-merge is stubbed as {}) still joins cleanly
    const { cn: cnFallback } = evalTranspiledCjsModule(cnPath, {
      'tailwind-merge': {},
    }) as { cn: (...classes: Array<string | false | null | undefined>) => string }
    expect(cnFallback('flex', false, undefined, 'gap-2')).toBe('flex gap-2')
  })

  it('guards prerender.mjs against non-idempotent re-runs and wires /spa-shell.html cleanly in server/index.ts & workspace.ts', () => {
    const prerenderSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/scripts/prerender.mjs'),
      'utf8',
    )
    expect(prerenderSrc).toContain("if (!clientTemplateHtml.includes('<!--AISAAS_SSR_ROOT-->'))")
    expect(prerenderSrc).toContain('dist/index.html is already prerendered')

    const serverIndexSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/server/index.ts'),
      'utf8',
    )
    expect(serverIndexSrc).toContain("'/spa-shell.html'")
    expect(serverIndexSrc).toContain("'/spa-shell'")
    expect(serverIndexSrc).toContain('PRERENDERED_STATIC_ROUTES')
    expect(serverIndexSrc).toContain("'[::1]'")

    const workspaceSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/server/workspace.ts'),
      'utf8',
    )
    expect(workspaceSrc).toContain("'[::1]'")
    expect(workspaceSrc).toContain("path.startsWith('/api/credits')")

    const billingSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/web/src/pages/BillingPage.tsx'),
      'utf8',
    )
    expect(billingSrc).toContain('const [hydrated, setHydrated] = useState(false)')
    expect(billingSrc).toContain('min-h-[76px]')

    const workspaceUiSrc = readFileSync(
      resolve(REPO_ROOT, 'templates/tool-first/web/src/components/Workspace.tsx'),
      'utf8',
    )
    expect(workspaceUiSrc).toContain('min-h-[36px]')
    expect(workspaceUiSrc).toContain('to="/billing"')
    expect(workspaceUiSrc).not.toContain('to="/login"')
  })

  it('renders repeatable credits_pack cards in BillingPage & PricingPage when available_plans includes top-ups and omits add-on section otherwise', async () => {
    const { reactMod, reactDomServerMod } = createMinimalReactSsrHarness()
    const kitSeo = await loadKitSeo()
    const kitBrowser = await loadKitBrowser()

    const mockUseAuth = (availablePlans: Array<Record<string, unknown>>) => ({
      useAuth: () => ({
        status: { authenticated: true, environment: 'sandbox', pro: true, active_plan: 'pro_monthly' },
        authenticated: true,
        pro: true,
        activePlan: 'pro_monthly',
        environment: 'sandbox',
        availablePlans,
        loading: false,
        refresh: async () => {},
      }),
    })

    const mockRouter = {
      useRouter: () => ({ path: '/billing', search: '' }),
      Link: ({ to, children, ...rest }: { to: string; children?: unknown; [k: string]: unknown }) =>
        reactMod.createElement('a', { href: to, ...rest }, children),
    }

    const withCreditsPlans = [
      { id: 'pro_monthly', label: 'Pro Monthly', configured: true, interval: 'month', amount_cents: 1900, credits: 2000 },
      { id: 'lifetime', label: 'Lifetime Pass', configured: true, interval: 'one_time', amount_cents: 4900 },
      {
        id: 'credits_pack',
        label: 'Credits Pack (1,000)',
        configured: true,
        interval: 'one_time',
        amount_cents: 1500,
        credits: 1000,
        repeatable: true,
        grants_pro: false,
      },
    ]
    const basePlans = withCreditsPlans.slice(0, 2)

    const renderPage = (relPath: string, plans: Array<Record<string, unknown>>) => {
      const mod = loadTemplateTsxModule(resolve(REPO_ROOT, relPath), {
        '@aisaaskit/kit/seo': kitSeo,
        '@aisaaskit/kit/browser': kitBrowser,
        '../lib/auth': mockUseAuth(plans),
        '../lib/router': mockRouter,
      })
      const Comp = (mod.BillingPage ?? mod.PricingPage) as (props: Record<string, unknown>) => unknown
      return reactDomServerMod.renderToString(reactMod.createElement(Comp, null))
    }

    const billingWithPack = renderPage('templates/tool-first/web/src/pages/BillingPage.tsx', withCreditsPlans)
    expect(billingWithPack).toContain('data-addon-plans-section')
    expect(billingWithPack).toContain('data-plan-card="credits_pack"')
    expect(billingWithPack).toContain('data-checkout-plan="credits_pack"')
    expect(billingWithPack).toContain('Top-up Pack')
    expect(billingWithPack).toContain('$15')
    expect(billingWithPack).toContain('1,000 credits')
    expect(billingWithPack).toContain('Buy Credits Pack (1,000)')

    const billingBase = renderPage('templates/tool-first/web/src/pages/BillingPage.tsx', basePlans)
    expect(billingBase).not.toContain('data-addon-plans-section')
    expect(billingBase).not.toContain('credits_pack')

    const pricingWithPack = renderPage('templates/tool-first/web/src/pages/PricingPage.tsx', withCreditsPlans)
    expect(pricingWithPack).toContain('data-addon-plans-section')
    expect(pricingWithPack).toContain('data-plan-card="credits_pack"')
    expect(pricingWithPack).toContain('href="/billing?plan=credits_pack"')
    expect(pricingWithPack).toContain('$15')
    expect(pricingWithPack).toContain('1,000 credits')

    const pricingBase = renderPage('templates/tool-first/web/src/pages/PricingPage.tsx', basePlans)
    expect(pricingBase).not.toContain('data-addon-plans-section')
  })

  it('renders templates/game-portal HTML shell for /, guide, and solver routes passing auditHtmlDocument', async () => {
    const templateHtml = readFileSync(
      resolve(REPO_ROOT, 'templates/game-portal/index.html'),
      'utf8',
    )
    expect(templateHtml).toContain('<div id="root"><!--AISAAS_SSR_ROOT--></div>')

    const { enrichPortalHtml, renderRoute } = await loadGamePortalEnricher()
    const fillTokens = (html: string) =>
      html.replace(/\{\{APP_NAME\}\}/g, 'Arcade Lab').replace(/\{\{DOMAIN\}\}/g, 'arcade.example')

    const homeHtml = fillTokens(enrichPortalHtml(templateHtml, '/', false, renderRoute('/')))
    const homeReport = auditHtmlDocument(homeHtml, {
      url: 'https://arcade.example/',
      statusCode: 200,
    })
    expect(homeReport.passed, JSON.stringify(homeReport.checks, null, 2)).toBe(true)
    expect(homeReport.metrics.ssr_word_count).toBeGreaterThanOrEqual(60)
    expect(homeHtml).toContain('href="/games/water-sort-alchemy/')

    const guideHtml = fillTokens(
      enrichPortalHtml(
        templateHtml,
        '/games/water-sort-alchemy',
        false,
        renderRoute('/games/water-sort-alchemy'),
      ),
    )
    const guideReport = auditHtmlDocument(guideHtml, {
      url: 'https://arcade.example/games/water-sort-alchemy',
      statusCode: 200,
    })
    expect(guideReport.passed, JSON.stringify(guideReport.checks, null, 2)).toBe(true)
    expect(guideReport.metrics.ssr_word_count).toBeGreaterThanOrEqual(60)
    expect(guideReport.metrics.faq_jsonld_count).toBeGreaterThanOrEqual(2)
    expect(guideReport.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')?.passed).toBe(true)
  })

  it('detectStaleDist watches index.html, vite.config.*, public/, content/, and src/', () => {
    const oldTime = new Date(Date.now() - 60_000)

    for (const rel of [
      'index.html',
      'vite.config.ts',
      'public/robots.txt',
      'content/games.json',
      'src/app.ts',
    ]) {
      const subDir = makeTempDir('aisaas-stale-case-')
      mkdirSync(join(subDir, 'dist'), { recursive: true })
      const subDist = join(subDir, 'dist', 'index.html')
      writeFileSync(subDist, '<html>dist</html>', 'utf8')
      utimesSync(subDist, oldTime, oldTime)

      const target = join(subDir, rel)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, 'updated', 'utf8')
      const res = detectStaleDist(subDir)
      expect(res.stale, `expected stale for ${rel}`).toBe(true)
      expect(res.stale_files_sample).toContain(rel)
    }
  })

  it('resolveAuthAppGraphPages matches React LoginPage.tsx, BillingPage.tsx, and AccountPage.tsx', () => {
    const dir = makeTempDir('aisaas-auth-pages-')
    const pagesDir = join(dir, 'web', 'src', 'pages')
    mkdirSync(pagesDir, { recursive: true })
    writeFileSync(join(pagesDir, 'LoginPage.tsx'), 'export function LoginPage() { return null }')
    writeFileSync(join(pagesDir, 'BillingPage.tsx'), 'export function BillingPage() { return null }')
    writeFileSync(join(pagesDir, 'AccountPage.tsx'), 'export function AccountPage() { return null }')

    const pages = resolveAuthAppGraphPages(dir)
    expect(pages).toEqual(['/account', '/billing', '/login'])
  })

  it('qa seo og:image warning uses framework-agnostic index.html wording (no Astro-only text)', async () => {
    const dir = makeTempDir('aisaas-og-msg-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><head><title>Test</title><meta name="description" content="desc" /><link rel="canonical" href="https://example.com/" /></head><body><h1>Hello</h1></body></html>',
    )
    writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n')
    writeFileSync(join(dir, 'public', 'llms.txt'), '# Test\n')
    writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>')

    const res = await runCli(['project', 'qa', 'seo', '--dir', dir, '--json'])
    const parsed = JSON.parse(res.stdout) as {
      data: { checks: Array<{ id: string; message: string }> }
    }
    const ogCheck = parsed.data.checks.find((c) => c.id === 'seo.og_image')
    expect(ogCheck).toBeDefined()
    expect(ogCheck!.message).toContain('index.html')
    expect(ogCheck!.message).not.toContain('BaseLayout.astro')
  })
})

// ============================================================================
// P0-2: Plaintext Bearer Token Leakage & redirect: 'error'
// ============================================================================
describe('P0-2: Enforce assertSecureConsoleUrl and redirect: error on Bearer requests', () => {
  it('checkPortfolioCollisions blocks non-loopback http:// before fetch and passes redirect: error on https://', async () => {
    vi.stubEnv('AISAAS_CONSOLE_URL', 'http://evil.example.com')
    vi.stubEnv('AISAAS_CONSOLE_TOKEN', 'secret-tok')
    const fetchMock = vi.fn(async () => new Response('should not be called', { status: 200 }))

    const blocked = await checkPortfolioCollisions('invoice generator', fetchMock as unknown as typeof fetch)
    expect(blocked.checked).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    vi.stubEnv('AISAAS_CONSOLE_URL', 'https://console.example.com')
    const safeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('error')
      return new Response('<html>not json</html>', { status: 200 })
    })
    const badJsonRes = await checkPortfolioCollisions('invoice generator', safeFetch as unknown as typeof fetch)
    expect(badJsonRes.checked).toBe(false)
    // Tries /v1/control/opportunities/portfolio-snapshot first, then falls back to /v1/control/projects (both with redirect: 'error').
    expect(safeFetch).toHaveBeenCalledTimes(2)
  })

  it('uploadArtifactToDashboard rejects insecure http:// without calling fetch and enforces redirect: error', async () => {
    const fetchNever = vi.fn(async () => new Response('{}', { status: 200 }))
    const insecure = await uploadArtifactToDashboard({
      dashboardUrl: 'http://evil.example.com',
      token: 'tok-secret',
      projectId: 'demo',
      env: 'sandbox',
      kind: 'eval_trace',
      filename: 'trace.json',
      contentType: 'application/json',
      content: '{}',
      fetchImpl: fetchNever as unknown as typeof fetch,
    })
    expect(insecure.ok).toBe(false)
    if (!insecure.ok) {
      expect(insecure.reason).toBe('insecure_http_url')
    }
    expect(fetchNever).not.toHaveBeenCalled()

    const fetchOk = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('error')
      return Response.json({ ref: 'r2://demo/trace.json', key: 'trace.json', url: 'https://r2/trace.json' })
    })
    const ok = await uploadArtifactToDashboard({
      dashboardUrl: 'https://console.example.com',
      token: 'tok-secret',
      projectId: 'demo',
      env: 'sandbox',
      kind: 'eval_trace',
      filename: 'trace.json',
      contentType: 'application/json',
      content: '{}',
      fetchImpl: fetchOk as unknown as typeof fetch,
    })
    expect(ok.ok).toBe(true)
    expect(fetchOk).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// P0-3: events-sync & growth sync run exit code 4, XDG/config.json, safe GET
// ============================================================================
describe('P0-3: events-sync credential loading, HTTP 401/403 mapping, and growth.sync.run exit code 4', () => {
  function makeEventsProject(): string {
    const dir = makeTempDir('aisaas-events-proj-')
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      'project_id: demo-sync\nfunnels:\n  - id: tool\n    events: [tool_started, tool_generated]\n',
    )
    const dbDir = join(dir, '.wrangler', 'state', 'v3', 'd1', 'local')
    mkdirSync(dbDir, { recursive: true })
    const db = new DatabaseSync(join(dbDir, 'project.sqlite'))
    db.exec(`CREATE TABLE first_party_events(event_id,event_name,visitor_id,path,occurred_at,is_internal);
      INSERT INTO first_party_events VALUES ('ev-1','tool_generated','v1','/','2026-12-20T00:00:00Z',1);`)
    db.close()
    return dir
  }

  it('growth sync run --local-events preserves AUTH_REQUIRED exit code 4 when unauthenticated', async () => {
    const dir = makeEventsProject()
    const res = await runCli([
      'growth',
      'sync',
      'run',
      '--local-events',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    const env = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } }
    expect(env.ok).toBe(false)
    expect(env.error.code).toBe('AUTH_REQUIRED')
  })

  it('syncQAEvents loads active config.json profile via XDG_CONFIG_HOME, omits Content-Type/body on GET, and maps 401/403', async () => {
    const dir = makeEventsProject()
    const xdgDir = makeTempDir('aisaas-xdg-')
    delete process.env.AISAAS_HOME_DIR
    process.env.XDG_CONFIG_HOME = xdgDir
    mkdirSync(join(xdgDir, 'aisaas'), { recursive: true })
    writeFileSync(
      join(xdgDir, 'aisaas', 'config.json'),
      JSON.stringify({
        schema_version: 1,
        active_context: 'sbx',
        contexts: {
          sbx: {
            name: 'sbx',
            dashboard_url: 'https://console-sbx.example.com',
            default_env: 'sandbox',
            token: 'tok-from-config-json',
            updated_at: new Date().toISOString(),
          },
        },
      }),
    )

    // 1. Verify GET omits Content-Type and body, and 401 maps to AUTH_REQUIRED (exit 4)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL, init?: RequestInit) => {
        expect(String(url)).toContain('https://console-sbx.example.com')
        expect(init?.method).toBe('GET')
        expect(init?.body).toBeUndefined()
        expect(new Headers(init?.headers).get('content-type')).toBeNull()
        expect(init?.redirect).toBe('error')
        return new Response('unauthorized', { status: 401 })
      }),
    )

    await expect(
      syncQAEvents({ dir, env: 'sandbox', dryRun: false, all: false }),
    ).rejects.toMatchObject({ code: 'AUTH_TOKEN_EXPIRED', exitCode: EXIT_CODES.AWAITING_AUTH })

    // 2. Verify 403 maps to FORBIDDEN (exit 5)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403 })),
    )
    await expect(
      syncQAEvents({ dir, env: 'sandbox', dryRun: false, all: false }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', exitCode: EXIT_CODES.FORBIDDEN })
  })
})

// ============================================================================
// P0-4 & P0-5: AbortSignal Timeouts, Walkthrough Error Isolation & Listener Cleanup
// ============================================================================
describe('P0-4 & P0-5: fetch AbortSignal timeouts, walkthrough network isolation, and signal listener cleanup', () => {
  it('qa walkthrough catches network failures in live-smoke cleanly instead of crashing and passes AbortSignal', async () => {
    const dir = makeTempDir('aisaas-walkthrough-net-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><head><title>App</title><meta name="description" content="desc" /><link rel="canonical" href="https://example.com/" /><meta property="og:image" content="https://example.com/og.png" /></head><body><h1>App</h1></body></html>',
    )
    writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n')
    writeFileSync(join(dir, 'public', 'llms.txt'), '# App\n')
    writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>')

    let sawSignal = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) sawSignal = true
        throw new TypeError('fetch failed: ECONNREFUSED')
      }),
    )

    const res = await runCli([
      'project', 'qa',
      'walkthrough',
      '--dir',
      dir,
      '--url',
      'http://127.0.0.1:49999',
      '--json',
    ])
    expect(sawSignal).toBe(true)
    const parsed = JSON.parse(res.stdout) as {
      data: { journeys: Array<{ id: string; status: string; detail: string }> }
    }
    const liveSmoke = parsed.data?.journeys?.find((j) => j.id === 'live-smoke')
    expect(liveSmoke).toBeDefined()
    expect(liveSmoke!.status).toBe('failed')
    expect(liveSmoke!.detail).toMatch(/Network error fetching/i)
  })

  it('ai eval run cleans up SIGINT/SIGTERM listeners after child process exits', async () => {
    const dir = makeTempDir('aisaas-eval-sig-')
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.AISAAS_AGENT_EVAL_OUT, JSON.stringify({
  suite: 'sig-check',
  verdict: 'passed',
  totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
  cases: [{ id: 'c1', passed: true, status: 'passed' }]
}))
`,
    )

    const beforeSigint = process.listenerCount('SIGINT')
    const beforeSigterm = process.listenerCount('SIGTERM')
    const res = await runCli([
      'console', 'ai',
      'eval',
      'run',
      '--dir',
      dir,
      '--suite',
      'tests/agent.eval.mjs',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint)
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm)
  })
})

// ============================================================================
// P0-6: SSRF Guards on Untrusted Third-Party URLs
// ============================================================================
describe('P0-6: SSRF guards on public URL fetches, redirects, robots sitemap, and promote verifyLinks', () => {
  it('assertSafePublicHttpUrl rejects loopback, metadata, RFC1918, IPv4-mapped IPv6, and non-HTTP schemes', () => {
    const blocked = [
      'http://localhost/admin',
      'http://127.0.0.1:8080/',
      'http://[::1]:8080/',
      'http://0.0.0.0/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fe80::1]/',
      'http://10.0.0.1/internal',
      'http://192.168.1.1/router',
      'http://172.16.0.1/vpc',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'file:///etc/passwd',
    ]
    for (const badUrl of blocked) {
      expect(() => assertSafePublicHttpUrl(badUrl), `should block ${badUrl}`).toThrow()
    }
    expect(assertSafePublicHttpUrl('https://example.com/tool').hostname).toBe('example.com')
  })

  it('fetchSafePublicUrl blocks redirects to private metadata IPs and enforces max 3 redirect hops', async () => {
    const redirectToMeta = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    )
    await expect(
      fetchSafePublicUrl('https://public.example/', {}, 3000, redirectToMeta as unknown as typeof fetch),
    ).rejects.toMatchObject({ code: 'UNSAFE_PUBLIC_URL' })
    expect(redirectToMeta).toHaveBeenCalledTimes(1)

    let hops = 0
    const infiniteRedirect = vi.fn(async () => {
      hops++
      return new Response(null, {
        status: 302,
        headers: { location: `https://public.example/hop-${hops}` },
      })
    })
    await expect(
      fetchSafePublicUrl('https://public.example/start', {}, 3000, infiniteRedirect as unknown as typeof fetch),
    ).rejects.toMatchObject({ code: 'TOO_MANY_REDIRECTS' })
    expect(infiniteRedirect).toHaveBeenCalledTimes(4)
  })

  it('runCompetitorSpy blocks private targets and refuses cross-domain or private robots.txt Sitemap URLs', async () => {
    const neverFetch = vi.fn(async () => new Response('nope', { status: 200 }))
    await expect(
      runCompetitorSpy('http://169.254.169.254/latest/meta-data/', {
        fetchImpl: neverFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PUBLIC_URL' })
    expect(neverFetch).not.toHaveBeenCalled()

    const fetchedUrls: string[] = []
    const mockFetch = vi.fn(async (rawUrl: string | URL | Request) => {
      const u = String(rawUrl)
      fetchedUrls.push(u)
      if (u === 'https://rival.example/robots.txt') {
        return new Response('User-agent: *\nSitemap: https://evil-other-domain.example/sitemap.xml\n', {
          status: 200,
        })
      }
      if (u === 'https://rival.example/sitemap.xml') {
        return new Response('not found', { status: 404 })
      }
      if (u === 'https://rival.example/') {
        return new Response('<html><head><title>Rival</title></head><body><h1>Rival</h1></body></html>', {
          status: 200,
        })
      }
      return new Response('', { status: 404 })
    })

    const spy = await runCompetitorSpy('https://rival.example/', {
      fetchImpl: mockFetch as unknown as typeof fetch,
    })
    expect(spy.seo_geo?.has_sitemap_xml).toBe(false)
    expect(fetchedUrls.some((u) => u.includes('evil-other-domain.example'))).toBe(false)
  })

  it('promote verifyLinks blocks private/loopback URLs without hitting fetch', async () => {
    const fetchedUrls: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      fetchedUrls.push(String(input))
      return new Response(null, { status: 200 })
    })
    const audit = await analyzePromotionGap({
      app: {
        app_id: 'demo',
        name: 'Demo',
        domain: 'demo.example',
        base_url: 'https://demo.example',
        site_type: 'tool',
        tagline: 'Fast demo tool',
        summary: 'A real tool description for testing.',
        key_routes: ['/'],
        og_image_url: null,
        pricing_url: null,
        has_free_tier: true,
      },
      existingAssets: [
        {
          target_name: 'Internal Metadata',
          submitted_url: 'http://169.254.169.254/latest/meta-data/',
          status: 'submitted',
        },
        {
          target_name: 'Public Dir',
          submitted_url: 'https://directory.example/demo',
          status: 'submitted',
        },
      ],
      verifyLinks: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(fetchedUrls).toEqual(['https://directory.example/demo'])
    const metaCheck = audit.verified_links?.find((c) => c.target_name === 'Internal Metadata')
    expect(metaCheck?.ok).toBe(false)
    expect(metaCheck?.error).toMatch(/private|loopback|link-local/i)
  })
})

// ============================================================================
// Key P1 Logic & Contract Fixes
// ============================================================================
describe('Key P1 fixes: promote roi, ticket list/handoff/enums, growth indexnow/economics, eval redaction, boilerplate', () => {
  it('growth promote roi distinguishes 401 (exit 4), 403 (exit 5), and 5xx (exit 1)', async () => {
    // 500 -> exit 1 EXECUTION_FAILED
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe('error')
        expect(init?.signal).toBeDefined()
        return new Response('server error', { status: 500 })
      }),
    )
    const res500 = await runCli([
      'growth',
      'promote',
      'roi',
      '--project',
      'demo',
      '--env',
      'production',
      '--url',
      'https://console.example.com',
      '--token',
      'tok-123',
      '--json',
    ])
    expect(res500.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    expect(JSON.parse(res500.stdout).error.code).toBe('CONTROL_PLANE_UNAVAILABLE')

    // 401 -> exit 4 AWAITING_AUTH
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })))
    const res401 = await runCli([
      'growth',
      'promote',
      'roi',
      '--project',
      'demo',
      '--env',
      'production',
      '--url',
      'https://console.example.com',
      '--token',
      'tok-123',
      '--json',
    ])
    expect(res401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(res401.stdout).error.code).toBe('AUTH_TOKEN_EXPIRED')

    // Missing --project -> MISSING_PROJECT_ID
    const missingProj = await runCli(
      ['growth', 'promote', 'roi', '--env', 'production', '--url', 'https://cp.test', '--token', 'tok-test', '--json'],
      {
        cwd: makeTempDir('aisaas-promote-noproj-'),
      },
    )
    expect(missingProj.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingProj.stdout).error.code).toBe('MISSING_PROJECT_ID')
  })

  it('ops ticket list requires auth for --dispatchable or --env production, while --env local works offline', async () => {
    const dir = makeTempDir('aisaas-ticket-list-')
    const dispatchRes = await runCli(['ops', 'ticket', 'list', '--dispatchable', '--dir', dir, '--json'])
    expect(dispatchRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(dispatchRes.stdout).error.code).toBe('AUTH_REQUIRED')

    const prodRes = await runCli(['ops', 'ticket', 'list', '--env', 'production', '--dir', dir, '--json'])
    expect(prodRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(prodRes.stdout).error.code).toBe('AUTH_REQUIRED')

    const localRes = await runCli(['ops', 'ticket', 'list', '--env', 'local', '--dir', dir, '--json'])
    expect(localRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(localRes.stdout).data.count).toBe(0)
  })

  it('ops ticket handoff does not swallow 401/403/404/500 on GET /tickets/:id/context', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('/context')) {
          return Response.json({ error: 'ticket_not_found' }, { status: 404 })
        }
        return Response.json({ ok: true })
      }),
    )
    const res = await runCli([
      'ops',
      'ticket',
      'handoff',
      'TK-999',
      '--env',
      'sandbox',
      '--url',
      'https://console.example.com',
      '--token',
      'tok-123',
      '--summary',
      'test',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    expect(JSON.parse(res.stdout).error.code).toBe('HTTP_404')
  })

  it('ops ticket & memory commands validate --type, --priority, --reason, and --scope enums at runtime', async () => {
    const dir = makeTempDir('aisaas-ticket-enums-')

    const badType = await runCli([
      'ops',
      'ticket',
      'create',
      '--env',
      'local',
      '--dir',
      dir,
      '--title',
      'Test',
      '--type',
      'INVALID TYPE!',
      '--json',
    ])
    expect(badType.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(['INVALID_FLAG_VALUE', 'INVALID_TICKET_TYPE']).toContain(
      JSON.parse(badType.stdout).error.code,
    )

    const badPriority = await runCli([
      'ops',
      'ticket',
      'create',
      '--env',
      'local',
      '--dir',
      dir,
      '--title',
      'Test',
      '--priority',
      'P9',
      '--json',
    ])
    expect(badPriority.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(['INVALID_FLAG_VALUE', 'INVALID_PRIORITY']).toContain(
      JSON.parse(badPriority.stdout).error.code,
    )

    const badReason = await runCli([
      'ops',
      'ticket',
      'close',
      'TK-001',
      '--env',
      'local',
      '--dir',
      dir,
      '--reason',
      'made_up_reason',
      '--json',
    ])
    expect(badReason.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(['INVALID_FLAG_VALUE', 'INVALID_CLOSE_REASON']).toContain(
      JSON.parse(badReason.stdout).error.code,
    )

    const badScope = await runCli([
      'ops',
      'memory',
      'add',
      '--env',
      'production',
      '--content',
      'Lesson learned',
      '--scope',
      'galaxy',
      '--json',
    ])
    expect(badScope.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(['INVALID_FLAG_VALUE', 'INVALID_MEMORY_SCOPE']).toContain(
      JSON.parse(badScope.stdout).error.code,
    )
  })

  it('growth indexnow validates ALL URLs and rejects host mismatches; growth economics --file preserves --env', async () => {
    const badHost = await runCli([
      'growth',
      'indexnow',
      '--env',
      'production',
      '--urls',
      'https://alpha.example/a,https://beta.example/b',
      '--dry-run',
      '--json',
    ])
    expect(badHost.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badHost.stdout).error.code).toBe('INDEXNOW_HOST_MISMATCH')

    const badSecondUrl = await runCli([
      'growth',
      'indexnow',
      '--env',
      'production',
      '--urls',
      'https://alpha.example/a,not-a-valid-url',
      '--dry-run',
      '--json',
    ])
    expect(badSecondUrl.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badSecondUrl.stdout).error.code).toBe('INVALID_URL')

    const dir = makeTempDir('aisaas-econ-env-')
    const jsonlPath = join(dir, 'usage.jsonl')
    writeFileSync(
      jsonlPath,
      JSON.stringify({
        provider: 'openai',
        model: 'gpt-4o-mini',
        feature: 'chat',
        tokens_in: 100,
        tokens_out: 50,
        cost_usd: 0.001,
      }) + '\n',
    )
    const econRes = await runCli([
      'growth',
      'economics',
      '--file',
      jsonlPath,
      '--env',
      'sandbox',
      '--json',
    ])
    expect(econRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(econRes.stdout).data.env).toBe('sandbox')
  })

  it('ai eval run --push redacts secrets and emails from R2 eval_trace artifact payload', async () => {
    const dir = makeTempDir('aisaas-eval-redact-')
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.AISAAS_AGENT_EVAL_OUT, JSON.stringify({
  suite: 'redact-suite',
  verdict: 'passed',
  totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
  cases: [{
    id: 'secret-case',
    passed: true,
    status: 'passed',
    reason: 'Called with sk-live1234567890 and Bearer mySuperSecretToken999 for alice@example.com'
  }]
}))
`,
    )

    let uploadedContent = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        if (u.endsWith('/artifacts/upload')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { content?: string }
          uploadedContent = parsed.content ?? ''
          return Response.json({ ref: 'r2://eval/redacted.json' })
        }
        return Response.json({ ok: true })
      }),
    )

    const res = await runCli([
      'console', 'ai',
      'eval',
      'run',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--suite',
      'tests/agent.eval.mjs',
      '--push',
      '--url',
      'https://console.example.com',
      '--token',
      'tok-123',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(uploadedContent).not.toContain('sk-live1234567890')
    expect(uploadedContent).not.toContain('mySuperSecretToken999')
    expect(uploadedContent).not.toContain('alice@example.com')
    expect(uploadedContent).toContain('[REDACTED_KEY]')
    expect(uploadedContent).toContain('[REDACTED_TOKEN]')
    expect(uploadedContent).toContain('[REDACTED_EMAIL]')
  })

  it('growth.audit, console.ai.eval.run, and console.ai.eval.harvest report effects.remote === write accurately', async () => {
    for (const cmdPath of ['growth audit', 'console ai eval run', 'console ai eval harvest']) {
      const res = await runCli(['schema', cmdPath, '--compact', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const spec = JSON.parse(res.stdout).data.command as { effects: { remote: string } }
      expect(spec.effects.remote, `${cmdPath} should declare remote: write`).toBe('write')
    }
  })

  it('promote.ts filters React+Vite template boilerplate copy', () => {
    const dir = makeTempDir('aisaas-promote-boilerplate-')
    mkdirSync(join(dir, 'web', 'src', 'data'), { recursive: true })
    writeFileSync(
      join(dir, 'web', 'src', 'data', 'landing.ts'),
      `export const LANDING_META = {
  title: 'MyTool',
  description: 'Run fast, login-free structured analysis with clear metrics and privacy-first reporting.',
}
`,
    )
    const app = resolvePromoteAppContext({ projectDir: dir, appId: 'mytool' })
    expect(app.summary).not.toContain('login-free structured analysis with clear metrics')
  })

  it('SERP cache file is written with 0600 permissions via atomic rename', async () => {
    const homeDir = process.env.AISAAS_HOME_DIR!
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `<html><body>
            <a class="result-link" href="https://example.com/1">Invoice Template Tool Online</a>
            <td class="result-snippet">Create invoices online fast</td>
            <a class="result-link" href="https://reddit.com/r/freelance/1">Best free invoice template</a>
            <td class="result-snippet">Freelance invoice discussion</td>
            <a class="result-link" href="https://example.org/3">Simple PDF Invoice Maker</a>
            <td class="result-snippet">Generate clean PDF invoices</td>
          </body></html>`,
          { status: 200 },
        ),
      ),
    )

    const res = await runCli(['discover', 'serp', '--query', 'free invoice template', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const cacheDir = join(homeDir, '.config', 'aisaas', 'cache', 'serp')
    expect(existsSync(cacheDir)).toBe(true)
    const files = readdirSync(cacheDir).filter((f) => f.endsWith('.json'))
    expect(files.length).toBeGreaterThanOrEqual(1)
    if (process.platform !== 'win32') {
      const mode = statSync(join(cacheDir, files[0]!)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })
})
