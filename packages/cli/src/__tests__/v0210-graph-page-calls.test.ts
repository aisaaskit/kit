import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { compileAppGraph } from '../services/project/graph.js'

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

describe('v0.2.10 TK-b90c6e2cfd25: AppGraph transitive page_calls & external script traversal', () => {
  it('follows index.astro -> ToolWorkbench.astro -> ../lib/workbench.ts and emits page_calls & tracker.track edges', async () => {
    const dir = makeTempDir('aisaas-graph-transitive-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'shared'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'lib', 'api'), { recursive: true })
    mkdirSync(join(dir, 'public', 'js'), { recursive: true })

    writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'feedfinch' }\n`, 'utf8')
    writeFileSync(
      join(dir, 'shared', 'tracking.ts'),
      `export const tracking = {
  events: {
    tool_started: { source: 'client', passive: false, destinations: ['first_party'] },
    tool_generated: { source: 'both', passive: false, destinations: ['first_party'] },
    checkout_started: { source: 'client', passive: false, destinations: ['first_party'] },
    unrelated_admin_event: { source: 'server', passive: false, destinations: ['first_party'] },
  },
}
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `import { Hono } from 'hono'
const app = new Hono()

app.post('/api/tool/analyze', async (c) => c.json({ ok: true }))
app.get('/api/archive', async (c) => c.json({ items: [] }))
app.post('/api/archive', async (c) => c.json({ ok: true }))
app.delete('/api/archive/:id', async (c) => c.json({ ok: true }))
app.post('/api/billing/checkout', async (c) => c.json({ url: 'https://checkout.test' }))
app.get('/api/auth/google', async (c) => c.redirect('/'))

export default app
`,
      'utf8',
    )

    // index.astro -> ToolWorkbench.astro -> ../lib/workbench.ts -> ./api (barrel index.ts)
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
import ToolWorkbench from '../components/ToolWorkbench.astro'
---
<main>
  <h1>FeedFinch</h1>
  <ToolWorkbench />
</main>
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'components', 'ToolWorkbench.astro'),
      `---
// Workbench shell
---
<section id="workbench">
  <button id="run-btn" data-track="tool_started">Analyze</button>
</section>
<script>
  import { runAnalysis, saveArchive, deleteArchiveItem } from '../lib/workbench.ts'
  void runAnalysis
  void saveArchive
  void deleteArchiveItem
</script>
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'workbench.ts'),
      `import { request } from './api'
import { tracking } from '../../../shared/tracking'

void tracking

export async function runAnalysis(input: string) {
  tracker.track('tool_generated', { mode: 'quick' })
  return fetch('/api/tool/analyze', { method: 'POST', body: JSON.stringify({ input }) })
}

export async function saveArchive(payload: unknown) {
  return request('/api/archive', { method: 'POST', body: JSON.stringify(payload) })
}

export async function deleteArchiveItem(id: string) {
  return fetch(\`/api/archive/\${encodeURIComponent(id)}?hard=1\`, { method: 'DELETE' })
}
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'api', 'index.ts'),
      `export { request } from './client.js'
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'api', 'client.ts'),
      `export async function request(url: string, init?: RequestInit) {
  return fetch(url, init)
}
`,
      'utf8',
    )

    // login.astro calling /api/auth/google
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'login.astro'),
      `<main><a href="/api/auth/google">Sign in with Google</a></main>\n`,
      'utf8',
    )

    // billing.astro loading external script /js/billing-page.js
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'billing.astro'),
      `<main>
  <h1>Billing</h1>
  <button id="upgrade-btn">Upgrade</button>
  <script src="/js/billing-page.js" defer></script>
</main>
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'public', 'js', 'billing-page.js'),
      `document.getElementById('upgrade-btn')?.addEventListener('click', async () => {
  tracker.track('checkout_started')
  await fetch('/api/billing/checkout', { method: 'POST' })
})
`,
      'utf8',
    )

    const graph = compileAppGraph(dir)

    const pageCallsFor = (pageId: string) =>
      graph.edges
        .filter((e) => e.from === pageId && e.kind === 'page_calls')
        .map((e) => e.to)
        .sort()

    const emitsFor = (pageId: string) =>
      graph.edges
        .filter((e) => e.from === pageId && e.kind === 'emits')
        .map((e) => e.to)
        .sort()

    // index.astro transitively calls /api/tool/analyze, /api/archive, and /api/archive/:id
    expect(pageCallsFor('page:/')).toEqual([
      'action:archive',
      'action:archive_id',
      'action:tool_analyze',
    ])

    // billing.astro calls /api/billing/checkout via <script src="/js/billing-page.js" defer>
    expect(pageCallsFor('page:/billing')).toEqual(['action:billing_checkout'])

    // login.astro calls /api/auth/google
    expect(pageCallsFor('page:/login')).toEqual(['action:auth_google'])

    // Tracking events discovered across components + client modules + public scripts,
    // WITHOUT flooding unrelated_admin_event from imported shared/tracking.ts
    expect(emitsFor('page:/')).toEqual([
      'tracking_event:tool_generated',
      'tracking_event:tool_started',
    ])
    expect(emitsFor('page:/billing')).toEqual(['tracking_event:checkout_started'])

    // Verify CLI `app graph export --no-write --json` exposes the same page_calls edges
    const expRes = await runCli(['project', 'graph', 'export', '--dir', dir, '--no-write', '--json'])
    expect(expRes.exitCode).toBe(EXIT_CODES.OK)
    const exported = JSON.parse(expRes.stdout).data.graph as {
      edges: Array<{ from: string; to: string; kind: string }>
    }
    expect(
      exported.edges.filter((e) => e.from === 'page:/' && e.kind === 'page_calls').map((e) => e.to).sort(),
    ).toEqual(['action:archive', 'action:archive_id', 'action:tool_analyze'])
    expect(
      exported.edges.filter((e) => e.from === 'page:/billing' && e.kind === 'page_calls').map((e) => e.to),
    ).toEqual(['action:billing_checkout'])
  })

  it('resolves external scripts from web/public/ and nested public script ES imports', () => {
    const dir = makeTempDir('aisaas-graph-web-public-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'web', 'public', 'js'), { recursive: true })

    writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'web-pub-demo' }\n`, 'utf8')
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `app.post('/api/billing/checkout', h)
app.get('/api/billing/status', h)
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'billing.astro'),
      `<main><script type="module" src="/js/billing-page.js?v=2"></script></main>\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'public', 'js', 'billing-page.js'),
      `import { loadStatus } from './billing-status.js'
loadStatus()
fetch('/api/billing/checkout', { method: 'POST' })
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'public', 'js', 'billing-status.js'),
      `export function loadStatus() {
  return fetch('/api/billing/status')
}
`,
      'utf8',
    )

    const graph = compileAppGraph(dir)
    const billingCalls = graph.edges
      .filter((e) => e.from === 'page:/billing' && e.kind === 'page_calls')
      .map((e) => e.to)
      .sort()
    expect(billingCalls).toEqual(['action:billing_checkout', 'action:billing_status'])
  })

  it('terminates cleanly on circular component/module imports and deep chains', () => {
    const dir = makeTempDir('aisaas-graph-cycles-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'lib'), { recursive: true })

    writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'cycle-demo' }\n`, 'utf8')
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `app.post('/api/cycle/a', h)
app.post('/api/cycle/b', h)
app.get('/api/deep/too-far', h)
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
import CompA from '../components/CompA.astro'
---
<CompA />
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'CompA.astro'),
      `---
import CompB from './CompB.astro'
import { callA } from '../lib/modA'
void callA
---
<CompB />
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'CompB.astro'),
      `---
import CompA from './CompA.astro'
import { callB } from '../lib/modB'
void CompA
void callB
---
<div>B</div>
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'modA.ts'),
      `import { callB } from './modB'
export function callA() {
  void callB
  return fetch('/api/cycle/a', { method: 'POST' })
}
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'modB.ts'),
      `import { callA } from './modA'
export function callB() {
  void callA
  return fetch('/api/cycle/b', { method: 'POST' })
}
`,
      'utf8',
    )

    // Deep chain exceeding max depth 6: page(0) -> d1(1) -> d2(2) -> d3(3) -> d4(4) -> d5(5) -> d6(6) -> d7(7)
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'deep.ts'),
      `import { d1 } from '../lib/d1'\nvoid d1\n`,
      'utf8',
    )
    for (let i = 1; i <= 6; i++) {
      writeFileSync(
        join(dir, 'web', 'src', 'lib', `d${i}.ts`),
        `import { d${i + 1} } from './d${i + 1}'\nexport const d${i} = d${i + 1}\n`,
        'utf8',
      )
    }
    writeFileSync(
      join(dir, 'web', 'src', 'lib', 'd7.ts'),
      `export const d7 = () => fetch('/api/deep/too-far')\n`,
      'utf8',
    )

    const graph = compileAppGraph(dir)
    const indexCalls = graph.edges
      .filter((e) => e.from === 'page:/' && e.kind === 'page_calls')
      .map((e) => e.to)
      .sort()
    expect(indexCalls).toEqual(['action:cycle_a', 'action:cycle_b'])

    // Bounded depth prevents traversing beyond depth 6
    const deepCalls = graph.edges.filter((e) => e.from === 'page:/deep' && e.kind === 'page_calls')
    expect(deepCalls).toEqual([])
  })

  it('normalizes dynamic segments and avoids false prefix collisions', () => {
    const dir = makeTempDir('aisaas-graph-dynamic-routes-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })

    writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'dyn-demo' }\n`, 'utf8')
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `app.get('/api/archive', h)
app.get('/api/reports/:id/export', h)
app.delete('/api/items/:id', h)
app.get('/api/prefix-only', h)
`,
      'utf8',
    )

    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'reports.js'),
      `export async function run(id) {
  await fetch(\`/api/reports/\${id}/export\`)
  await fetch('/api/items/' + id, { method: 'DELETE' })
  await fetch(\`/api/prefix-only/\${id}\`)
  // Unregistered '/api/archives' must NOT falsely match '/api/archive'
  await fetch('/api/archives')
}
`,
      'utf8',
    )

    const graph = compileAppGraph(dir)
    const calls = graph.edges
      .filter((e) => e.from === 'page:/reports' && e.kind === 'page_calls')
      .map((e) => e.to)
      .sort()
    expect(calls).toEqual([
      'action:items_id',
      'action:prefix_only',
      'action:reports_id_export',
    ])
  })
})
