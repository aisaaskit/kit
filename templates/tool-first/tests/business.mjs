import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
// Shared Chromium resolver (env overrides, ms-playwright chromium_headless_shell-* / chromium-* caches, system Chrome)
import { resolveChromiumExecutable } from './chromium.mjs'

export { resolveChromiumExecutable }

const url = new URL(process.env.AISAAS_JOURNEY_URL)
const isLocalHost = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
const isRemoteSandbox =
  url.hostname.endsWith('.workers.dev') && /(?:^|-)sandbox(?:\.|$)/i.test(url.hostname)
assert(
  isLocalHost || isRemoteSandbox,
  `tests/business.mjs only runs on localhost or *-sandbox.*.workers.dev (got ${url.hostname})`,
)
assert.equal(url.searchParams.get('utm_source'), 'qa')
const executablePath = resolveChromiumExecutable()
const browser = await chromium.launch(executablePath ? { executablePath } : {})
const steps = []
const pass = (id) => steps.push({ id, passed: true })
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 880 } })
  const navTimeout = isRemoteSandbox ? 25000 : 7000
  const gotoOptions = isRemoteSandbox
    ? { waitUntil: 'domcontentloaded', timeout: navTimeout }
    : undefined
  p.setDefaultTimeout(7000)
  if (isRemoteSandbox) {
    p.setDefaultNavigationTimeout(navTimeout)
  }
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  const res = await p.goto(url.href, gotoOptions)
  assert.match(res.headers()['x-robots-tag'] || '', /noindex/)
  const sample = '# Example\nRead more at https://example.com'
  await p.fill('#tool-input', sample)
  await p.click('#tool-form button[type=submit]')
  await p.waitForSelector('#analysis-result h3')
  assert.match(await p.textContent('#analysis-result h3'), /70\/100/)
  pass('anonymous')
  const probe = (path, body = {}) =>
    p.evaluate(
      async ([path, body]) =>
        (
          await fetch('/api/' + path, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-AISaaS-QA': '1',
              'X-Visitor-Id': localStorage.aisaasVisitor || '',
            },
            body: JSON.stringify(body),
          })
        ).status,
      [path, body],
    )
  if (isLocalHost) {
    assert.equal(await probe('billing/demo'), 401)
    assert.equal(await probe('tool/analyze', { input: '' }), 400)
    await p.click('#register')
    await p.waitForSelector('#secret:visible')
    const key = await p.textContent('#secret')
    assert.equal(key.length, 36)
    pass('register')
    assert.equal(await probe('billing/export', { input: sample }), 403)
    await p.click('#upgrade')
    await p.waitForSelector('#export:visible')
    assert.equal(await probe('billing/demo'), 200)
    pass('upgrade')
    await p.click('#logout')
    await p.waitForSelector('#login:visible')
    assert.equal(await probe('billing/export', { input: sample }), 403)
    pass('logout')
    assert.equal(await probe('auth/login', { key: 'invalid' }), 401)
    pass('negative')
    await p.fill('#key', key)
    await p.click('#login')
    await p.waitForSelector('#export:visible')
    pass('login')
    const [download] = await Promise.all([
      p.waitForEvent('download'),
      p.click('#export'),
    ])
    assert.equal(
      await readFile(await download.path(), 'utf8'),
      'Score,Words\n70,6\n',
    )
    await p.reload()
    await p.waitForSelector('#export:visible')
    assert.deepEqual(errors, [])
    pass('export')
    const counts = await p.evaluate(
      async () =>
        await (
          await fetch('/api/qa/counts', {
            headers: { 'x-visitor-id': localStorage.aisaasVisitor || '' },
          })
        ).json(),
    )
    assert.deepEqual(
      counts.map((row) => row.name),
      [
        'page_engaged',
        'tool_started',
        'tool_generated',
        'signed_in',
        'upgrade_intent',
        'demo_paid',
        'csv_exported',
      ],
    )
    assert.equal(counts.find((row) => row.name === 'demo_paid').count, 1)
    assert.equal(counts.find((row) => row.name === 'upgrade_intent').count, 2)
    pass('tracking')
  } else {
    const probeGet = (path) =>
      p.evaluate(
        async (path) =>
          (
            await fetch('/api/' + path, {
              headers: {
                'X-AISaaS-QA': '1',
                'X-Visitor-Id': localStorage.aisaasVisitor || '',
              },
            })
          ).status,
        path,
      )
    const probeJson = async (path) => {
      const result = await p.evaluate(async (path) => {
        const res = await fetch('/api/' + path, {
          headers: {
            'X-AISaaS-QA': '1',
            'X-Visitor-Id': localStorage.aisaasVisitor || '',
          },
        })
        const contentType = res.headers.get('content-type') || ''
        const text = await res.text()
        return { status: res.status, contentType, text }
      }, path)
      assert(
        result.contentType.toLowerCase().includes('application/json'),
        `Expected application/json from /api/${path}, got "${result.contentType}"`,
      )
      return { status: result.status, json: JSON.parse(result.text) }
    }
    assert.equal(await probe('billing/demo'), 403)
    assert.equal(await probe('auth/register'), 403)
    assert.equal(await probe('auth/login', { key: 'invalid' }), 403)
    assert.equal(await probe('billing/export', { input: sample }), 403)
    assert.equal(await probe('tool/analyze', { input: '' }), 400)
    assert.equal(await probeGet('qa/counts'), 404)
    assert.equal(await probeGet('account/me'), 401)
    assert.equal(await probe('billing/sandbox-activate'), 401)
    pass('sandbox-boundaries')

    const authStatus = await probeJson('auth/status')
    assert.equal(authStatus.status, 200)
    assert.equal(authStatus.json.authenticated, false)
    assert.equal(authStatus.json.local, false)
    assert.equal(authStatus.json.environment, 'sandbox')

    const billingConfig = await probeJson('billing/config')
    assert.equal(billingConfig.status, 200)
    assert.equal(Array.isArray(billingConfig.json.available_plans), true)
    pass('sandbox-config')

    const pricingRes = await p.goto(
      new URL('/pricing?utm_source=qa', url.origin).href,
      gotoOptions,
    )
    assert.equal(pricingRes.status(), 200)
    assert.match(pricingRes.headers()['x-robots-tag'] || '', /noindex/)
    await p.waitForSelector('h1')

    const billingRes = await p.goto(
      new URL('/billing?utm_source=qa', url.origin).href,
      gotoOptions,
    )
    assert.equal(billingRes.status(), 200)
    assert.match(billingRes.headers()['x-robots-tag'] || '', /noindex/)
    await p.waitForSelector('#billing-status-bar')
    await p.waitForFunction(
      () =>
        (document.querySelector('#billing-env-badge')?.textContent || '')
          .trim()
          .toUpperCase() === 'SANDBOX',
      null,
      { timeout: 15000 },
    )
    assert.equal(await p.locator('#billing-message[data-tone="error"]').count(), 0)
    assert.deepEqual(errors, [])
    pass('sandbox-pages')
  }
  console.log(JSON.stringify({ steps }))
} finally {
  await browser.close()
}
