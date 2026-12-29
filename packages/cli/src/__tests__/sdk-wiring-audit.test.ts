import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { auditSdkMainPathWiring } from '../services/project/index.js'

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

function createVerifiableAppFixture(opts?: { declareSdk?: boolean }): string {
  const declareSdk = opts?.declareSdk ?? true
  const dir = makeTempDir('aisaas-sdk-wiring-')

  mkdirSync(join(dir, '.aisaas'), { recursive: true })
  mkdirSync(join(dir, 'shared'), { recursive: true })
  mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
  mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
  mkdirSync(join(dir, 'web', 'src', 'layouts'), { recursive: true })
  mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
  mkdirSync(join(dir, 'web', 'src', 'lib'), { recursive: true })
  mkdirSync(join(dir, 'public'), { recursive: true })

  const recCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
  const recKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'wiring-fixture',
        private: true,
        dependencies: declareSdk
          ? {
              '@aisaaskit/core': `^${recCore}`,
              '@aisaaskit/kit': `^${recKit}`,
            }
          : {
              hono: '^4.0.0',
            },
      },
      null,
      2,
    ),
    'utf8',
  )

  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default {
  projectId: 'wiring-fixture',
  template: 'worker-ssr',
  domains: {
    sandbox: 'https://sandbox.wiring.example.com',
    production: 'https://wiring.example.com',
  },
} as const
`,
    'utf8',
  )

  writeFileSync(
    join(dir, '.aisaas', 'profile.yaml'),
    `project_id: wiring-fixture
template: worker-ssr
autonomy: A2
funnels:
  - id: core_tool
    events:
      - page_view
      - tool_generated
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    `{
  "name": "wiring-fixture",
  "main": "server/index.ts",
  "compatibility_date": "2026-01-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "wiring-db",
      "database_id": "11111111-aaaa-bbbb-cccc-111111111111"
    }
  ],
  "vars": {
    "SITE_URL": "https://wiring.example.com"
  }
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'shared', 'tracking.ts'),
    `export const ALLOWED_EVENTS = new Set<string>([
  'page_view',
  'tool_generated',
])
`,
    'utf8',
  )

  writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')
  writeFileSync(join(dir, 'public', 'llms.txt'), '# Wiring Fixture\n', 'utf8')
  writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>\n', 'utf8')

  writeFileSync(
    join(dir, 'web', 'src', 'layouts', 'BaseLayout.astro'),
    `---
import { buildPageHeadMeta, renderPageHeadHtml } from '@aisaaskit/kit/seo'
const meta = buildPageHeadMeta({
  title: 'Wiring Fixture Tool',
  description: 'Verify real SDK main-path wiring.',
  canonicalUrl: 'https://wiring.example.com/',
  env: 'production',
})
const headHtml = renderPageHeadHtml(meta)
---
<!doctype html>
<html>
  <head set:html={headHtml}></head>
  <body><slot /></body>
</html>
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'web', 'src', 'components', 'AnswerCard.astro'),
    '<section><slot /></section>',
    'utf8',
  )
  writeFileSync(
    join(dir, 'web', 'src', 'components', 'ComparisonTable.astro'),
    '<table><thead><tr><th>A</th></tr></thead><tbody></tbody></table>',
    'utf8',
  )
  writeFileSync(
    join(dir, 'web', 'src', 'components', 'FaqAccordion.astro'),
    `---
import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
const { items = [] } = Astro.props
const faqJsonLd = buildFaqPageJsonLd(items)
---
{items.map((item) => <details><summary>{item.question}</summary><p>{item.answer}</p></details>)}
<script type="application/ld+json" set:html={JSON.stringify(faqJsonLd)} />
`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'web', 'src', 'components', 'ResultSpacer.astro'),
    '<div style="min-height: 120px"><slot /></div>',
    'utf8',
  )
  writeFileSync(
    join(dir, 'web', 'src', 'components', 'RelatedLinks.astro'),
    '<a href="/next/">Next</a>',
    'utf8',
  )
  writeFileSync(
    join(dir, 'web', 'src', 'components', 'ResponsivePicture.astro'),
    '<picture><img src="/a.svg" width="640" height="360" /></picture>',
    'utf8',
  )

  writeFileSync(
    join(dir, 'web', 'src', 'pages', 'index.astro'),
    `---
import BaseLayout from '../layouts/BaseLayout.astro'
const faqs = [
  { question: 'How does it work?', answer: 'It uses the real SDK.' },
  { question: 'Is it verified?', answer: 'Yes, by sdk.wiring_audit.' },
]
---
<BaseLayout>
  <h1>Wiring Fixture Tool</h1>
  <ResponsivePicture src="/a.svg" alt="a" width={640} height={360} />
  <ResultSpacer minHeightPx={120}>ok</ResultSpacer>
  <AnswerCard summary="TLDR" />
  <ComparisonTable caption="Specs" rows={[]} />
  <FaqAccordion items={faqs} />
  <RelatedLinks links={[]} />
</BaseLayout>
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'server', 'index.ts'),
    `export default {
  async fetch(): Promise<Response> {
    return new Response('ok')
  },
}
`,
    'utf8',
  )

  return dir
}

describe('sdk.wiring_audit real-SDK-usage gate in aisaas project verify', () => {
  it('fails app verify when a source file shadows defineAction locally instead of importing @aisaaskit/core', async () => {
    const dir = createVerifiableAppFixture()
    writeFileSync(
      join(dir, 'server', 'actions', 'analyzeTool.ts'),
      `function defineAction<TIn, TOut>(def: { name: string; handler: (i: TIn) => TOut }) {
  return def
}

export const analyzeTool = defineAction({
  name: 'analyzeTool',
  handler: (input: string) => input,
})
`,
      'utf8',
    )

    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const env = JSON.parse(res.stdout)
    expect(env.verdict).toBe('failed')
    expect(env.data.passed).toBe(false)
    expect(env.data.sdk_wiring.passed).toBe(false)
    expect(env.data.sdk_wiring.shadowed_primitives).toEqual([
      expect.objectContaining({
        file: 'server/actions/analyzeTool.ts',
        symbol: 'defineAction',
      }),
    ])
    const wiringCheck = env.data.checks.find((c: { id: string }) => c.id === 'sdk.wiring_audit')
    expect(wiringCheck?.passed).toBe(false)

    // Also verify const defineAction = ... is caught
    writeFileSync(
      join(dir, 'server', 'actions', 'analyzeTool.ts'),
      `export const defineAction = <T>(def: T) => def\n`,
      'utf8',
    )
    const constAudit = auditSdkMainPathWiring(dir)
    expect(constAudit.passed).toBe(false)
    expect(constAudit.shadowed_primitives.some((f) => f.file === 'server/actions/analyzeTool.ts')).toBe(true)
  })

  it('fails app verify when server/kit.ts imports @aisaaskit/kit/billing with zero callers (dead SDK wrapper)', async () => {
    const dir = createVerifiableAppFixture()
    writeFileSync(
      join(dir, 'server', 'kit.ts'),
      `import { createCheckoutCsp, verifyAndNormalizeBillingWebhook } from '@aisaaskit/kit/billing'

export const KIT_CSP = createCheckoutCsp(['paddle'])
export { verifyAndNormalizeBillingWebhook }
`,
      'utf8',
    )

    // Importing server/kit.ts only inside tests/ must NOT count as active usage
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'kit.test.ts'),
      `import { KIT_CSP } from '../server/kit.js'\nconsole.log(KIT_CSP)\n`,
      'utf8',
    )

    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const env = JSON.parse(res.stdout)
    expect(env.verdict).toBe('failed')
    expect(env.data.sdk_wiring.passed).toBe(false)
    expect(env.data.sdk_wiring.dead_sdk_wrappers).toEqual([
      expect.objectContaining({
        file: 'server/kit.ts',
        sdk_imports: ['@aisaaskit/kit/billing'],
      }),
    ])
    const wiringCheck = env.data.checks.find((c: { id: string }) => c.id === 'sdk.wiring_audit')
    expect(wiringCheck?.passed).toBe(false)
  })

  it('passes app verify when server/kit.ts is imported by server/index.ts and defineAction comes from @aisaaskit/core', async () => {
    const dir = createVerifiableAppFixture()
    writeFileSync(
      join(dir, 'server', 'kit.ts'),
      `import { defineAction } from '@aisaaskit/core'
import { createCheckoutCsp } from '@aisaaskit/kit/billing'

export const KIT_CSP = createCheckoutCsp(['paddle'])
export const analyzeToolAction = defineAction({
  name: 'analyzeTool',
  async handler(_ctx, input: unknown) {
    return input
  },
})
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `import { KIT_CSP, analyzeToolAction } from './kit.js'

export default {
  async fetch(): Promise<Response> {
    return new Response(JSON.stringify({ csp: KIT_CSP, action: analyzeToolAction.name }))
  },
}
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'tracker.ts'),
      `import { createBrowserTracker } from '@aisaaskit/kit/browser'
export const getBrowserTracker = () => createBrowserTracker({ endpoint: '/e', projectId: 'wiring-fixture', env: 'production' })
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
import BaseLayout from '../layouts/BaseLayout.astro'
const faqs = [
  { question: 'How does it work?', answer: 'It uses the real SDK.' },
  { question: 'Is it verified?', answer: 'Yes, by sdk.wiring_audit.' },
]
---
<BaseLayout>
  <h1>Wiring Fixture Tool</h1>
  <ResponsivePicture src="/a.svg" alt="a" width={640} height={360} />
  <ResultSpacer minHeightPx={120}>ok</ResultSpacer>
  <AnswerCard summary="TLDR" />
  <ComparisonTable caption="Specs" rows={[]} />
  <FaqAccordion items={faqs} />
  <RelatedLinks links={[]} />
  <script>
    import { getBrowserTracker } from '../lib/tracker'
    getBrowserTracker().track('page_view')
  </script>
</BaseLayout>
`,
      'utf8',
    )

    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.verdict).toBe('passed')
    expect(env.data.passed).toBe(true)
    expect(env.data.sdk_wiring.skipped).toBe(false)
    expect(env.data.sdk_wiring.passed).toBe(true)
    expect(env.data.sdk_wiring.shadowed_primitives).toEqual([])
    expect(env.data.sdk_wiring.dead_sdk_wrappers).toEqual([])
    expect(env.data.sdk_wiring.hand_written_duplicates).toEqual([])
    expect(env.data.sdk_wiring.used_subpaths).toEqual([
      '@aisaaskit/core',
      '@aisaaskit/kit/billing',
      '@aisaaskit/kit/browser',
      '@aisaaskit/kit/seo',
    ])
    const wiringCheck = env.data.checks.find((c: { id: string }) => c.id === 'sdk.wiring_audit')
    expect(wiringCheck?.passed).toBe(true)
  })

  it('surfaces hand-written Paddle HMAC, raw fetch("/e"), and FAQPage JSON-LD as warnings/notices (and blocks under --strict)', async () => {
    const dir = createVerifiableAppFixture()

    // Wired tracker.ts so dead_sdk_wrappers is NOT triggered
    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'tracker.ts'),
      `import { createBrowserTracker } from '@aisaaskit/kit/browser'
export const getBrowserTracker = () => createBrowserTracker({ endpoint: '/e', projectId: 'wiring-fixture', env: 'production' })
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
import BaseLayout from '../layouts/BaseLayout.astro'
const faqs = [
  { question: 'How?', answer: 'Yes.' },
  { question: 'Why?', answer: 'Because.' },
]
---
<BaseLayout>
  <h1>Wiring Fixture Tool</h1>
  <ResponsivePicture src="/a.svg" alt="a" width={640} height={360} />
  <ResultSpacer minHeightPx={120}>ok</ResultSpacer>
  <AnswerCard summary="TLDR" />
  <ComparisonTable caption="Specs" rows={[]} />
  <FaqAccordion items={faqs} />
  <RelatedLinks links={[]} />
  <script>
    import { getBrowserTracker } from '../lib/tracker'
    getBrowserTracker()
  </script>
</BaseLayout>
`,
      'utf8',
    )

    // 1. Hand-written Paddle HMAC in server/commerce.ts without @aisaaskit/kit/billing
    writeFileSync(
      join(dir, 'server', 'commerce.ts'),
      `export async function verifyPaddle(signature: string, raw: string, key: CryptoKey) {
  const ts = signature.match(/(?:^|;)ts=(\\d+)(?:;|$)/)?.[1]
  const h1 = signature.match(/(?:^|;)h1=([a-f0-9]+)(?:;|$)/)?.[1]
  if (!ts || !h1) return false
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(ts + ':' + raw))
}
`,
      'utf8',
    )

    // 2. Raw fetch('/e') in a frontend component despite web/src/lib/tracker.ts existing
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'ToolWorkbench.astro'),
      `<button id="run">Run</button>
<script>
  async function trackClick() {
    return fetch('/e', { method: 'POST', body: JSON.stringify({ event_name: 'tool_generated' }) })
  }
  void trackClick
</script>
`,
      'utf8',
    )

    // 3. Hand-written '@type': 'FAQPage' in .astro without @aisaaskit/kit/seo
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'FaqAccordion.astro'),
      `---
const { items = [] } = Astro.props
const faqJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: items.map((item) => ({
    '@type': 'Question',
    name: item.question,
    acceptedAnswer: { '@type': 'Answer', text: item.answer },
  })),
}
---
{items.map((item) => <details><summary>{item.question}</summary><p>{item.answer}</p></details>)}
<script type="application/ld+json" set:html={JSON.stringify(faqJsonLd)} />
`,
      'utf8',
    )

    // Default mode: passes with hand_written_duplicates and notices
    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.verdict).toBe('passed')
    expect(env.data.sdk_wiring.passed).toBe(true)
    const kinds = env.data.sdk_wiring.hand_written_duplicates.map((d: { kind: string }) => d.kind)
    expect(kinds).toEqual(
      expect.arrayContaining([
        'hand_written_paddle_hmac',
        'raw_fetch_analytics_endpoint',
        'hand_written_faq_jsonld',
      ]),
    )
    expect(env.notices.length).toBeGreaterThanOrEqual(3)
    expect(env.notices.some((n: string) => n.includes('server/commerce.ts'))).toBe(true)
    expect(env.notices.some((n: string) => n.includes('web/src/components/ToolWorkbench.astro'))).toBe(true)
    expect(env.notices.some((n: string) => n.includes('web/src/components/FaqAccordion.astro'))).toBe(true)

    // --strict mode: hand_written_duplicates become blocking failures
    const strictRes = await runCli(['project', 'verify', '--dir', dir, '--strict', '--json'])
    expect(strictRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const strictEnv = JSON.parse(strictRes.stdout)
    expect(strictEnv.verdict).toBe('failed')
    expect(strictEnv.data.sdk_wiring.passed).toBe(false)
  })

  it('skips wiring audit cleanly for legacy projects that do not declare @aisaaskit/core or @aisaaskit/kit', async () => {
    const dir = createVerifiableAppFixture({ declareSdk: false })
    writeFileSync(
      join(dir, 'server', 'actions', 'legacy.ts'),
      `function defineAction(def: unknown) { return def }\nexport const legacy = defineAction({})\n`,
      'utf8',
    )

    const audit = auditSdkMainPathWiring(dir)
    expect(audit).toMatchObject({
      skipped: true,
      ok: true,
      passed: true,
      used_subpaths: [],
      shadowed_primitives: [],
      dead_sdk_wrappers: [],
      hand_written_duplicates: [],
    })

    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout)
    expect(env.data.sdk_wiring.skipped).toBe(true)
    expect(env.data.sdk_wiring.ok).toBe(true)
    expect(env.data.checks.find((c: { id: string }) => c.id === 'sdk.wiring_audit')?.passed).toBe(true)
  })
})
