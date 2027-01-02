import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlaywrightPageLike, VisualLayoutDomSnapshot, ZeroJsDomSnapshot } from '../services/project/qa/types.js'
import {
  detectSlopMicrocopy,
  probeFourStateInteractionOnPage,
  sanitizeApiSummaryPayload,
} from '../services/project/qa/interaction-probe.js'
import {
  BLIND_REVIEW_PACKET_SCHEMA,
  CAPTURE_MANIFEST_SCHEMA,
  REQUIRED_BLIND_CRITIQUE_DIMENSIONS,
  buildBlindFirstTimeReviewPacket,
  compareBundleEvaluations,
  redactEvidenceSecrets,
  reevaluateWalkthroughEvidenceBundle,
  validateBlindCritiqueReceipt,
  writeWalkthroughEvidenceBundle,
  type BlindCritiqueReceipt,
} from '../services/project/qa/evidence-bundle.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// Deterministic 1x1 transparent PNG buffer
const DUMMY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const DUMMY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('4-State Interaction Probe, Sealed Evidence Bundle Reeval & Blind Critique Guard', () => {
  describe('1. detectSlopMicrocopy', () => {
    it('flags bare template slop labels and lorem ipsum substrings without false-positiving on domain microcopy', () => {
      const inputs = [
        'Submit',
        '  OUTPUT: ',
        '[Result]',
        'Input',
        'Enter text here...',
        'Sample 1',
        'No results yet.',
        'Something went wrong!',
        'Preview: Lorem ipsum dolor sit amet, consectetur adipiscing elit.',
        // Authentic domain-specific labels that MUST NOT be flagged:
        'Audit Contract Risk',
        'Submit Redline',
        'Export Result PDF',
        'Compare Unit Economics',
        'Sample 1: SaaS Enterprise MSA',
        'Input Schema Rules',
      ]

      const findings = detectSlopMicrocopy(inputs)
      const matchedRaw = findings.map((f) => f.raw_text)

      expect(matchedRaw).toContain('Submit')
      expect(matchedRaw).toContain('OUTPUT:')
      expect(matchedRaw).toContain('[Result]')
      expect(matchedRaw).toContain('Input')
      expect(matchedRaw).toContain('Enter text here...')
      expect(matchedRaw).toContain('Sample 1')
      expect(matchedRaw).toContain('No results yet.')
      expect(matchedRaw).toContain('Something went wrong!')
      expect(matchedRaw).toContain('Preview: Lorem ipsum dolor sit amet, consectetur adipiscing elit.')

      const loremFinding = findings.find((f) => f.raw_text.startsWith('Preview: Lorem ipsum'))
      expect(loremFinding?.match_kind).toBe('substring')
      expect(loremFinding?.matched_term).toBe('lorem ipsum')

      // Zero false positives on domain-native labels
      expect(matchedRaw).not.toContain('Audit Contract Risk')
      expect(matchedRaw).not.toContain('Submit Redline')
      expect(matchedRaw).not.toContain('Export Result PDF')
      expect(matchedRaw).not.toContain('Compare Unit Economics')
      expect(matchedRaw).not.toContain('Sample 1: SaaS Enterprise MSA')
      expect(matchedRaw).not.toContain('Input Schema Rules')
      expect(findings).toHaveLength(9)
    })

    it('handles pathological punctuation strings linearly (no ReDoS) and checks long strings for lorem ipsum', () => {
      const start = Date.now()
      const hugePunct = '.'.repeat(50_000)
      const longLorem = `${'A'.repeat(220)} Lorem ipsum dolor sit amet`
      const findings = detectSlopMicrocopy([hugePunct, longLorem])
      expect(Date.now() - start).toBeLessThan(500)
      expect(findings).toHaveLength(1)
      expect(findings[0]?.matched_term).toBe('lorem ipsum')
      expect(findings[0]?.match_kind).toBe('substring')
    })
  })

  describe('2. sanitizeApiSummaryPayload & redactEvidenceSecrets', () => {
    it('recursively strips credential/session/bulky keys and redacts Bearer, JWT, sk-, and aisaas_session tokens', () => {
      const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
      const fakeApiKey = `${'sk-pr'}${'oj-'}1234567890abcdef1234567890`
      const rawApiPayload = {
        ok: true,
        status: 200,
        code: 'AUDIT_COMPLETE',
        total: 3,
        count: 3,
        api_key: fakeApiKey,
        access_token: 'tok_top_secret_999',
        cookie: 'aisaas_session=sess_live_987654321; Path=/; HttpOnly',
        raw_body: '{"huge":"raw_dump"}',
        html: '<html><body>large html</body></html>',
        stack: 'Error: boom\n    at Object.<anonymous> (/srv/app.js:12:3)',
        data: {
          risk_score: 84,
          nested_secret: 'should_not_appear',
          session_id: 'sess_nested_123',
          upstream_header: `Authorization used Bearer ${fakeJwt} and fallback ${fakeApiKey}`,
          cookie_echo: 'Cookie: aisaas_session=sess_echo_555',
          trace: 'verbose internal trace',
        },
      }

      const summary = sanitizeApiSummaryPayload(rawApiPayload)
      const serialized = JSON.stringify(summary)

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe(200)
      expect(summary.code).toBe('AUDIT_COMPLETE')
      expect(summary.total).toBe(3)
      expect(summary.count).toBe(3)
      expect(summary.top_level_keys).toEqual(['ok', 'status', 'code', 'total', 'count', 'data'])

      expect(serialized).not.toContain('Bearer')
      expect(serialized).not.toContain('eyJhbGci')
      expect(serialized).not.toContain(fakeApiKey)
      expect(serialized).not.toContain('api_key')
      expect(serialized).not.toContain('access_token')
      expect(serialized).not.toContain('aisaas_session')
      expect(serialized).not.toContain('sess_live_987654321')
      expect(serialized).not.toContain('sess_nested_123')
      expect(serialized).not.toContain('should_not_appear')
      expect(serialized).not.toContain('raw_body')
      expect(serialized).not.toContain('large html')
      expect(serialized).not.toContain('verbose internal trace')
      expect(serialized).toContain('[REDACTED]')

      const counter = { count: 0 }
      const redacted = redactEvidenceSecrets(
        {
          console_errors: [
            `Fetch failed with header Bearer tok_abc123xyz and jwt ${fakeJwt}`,
            `Upstream rejected key ${fakeApiKey} for cookie aisaas_session=sess_cookie_999`,
          ],
          headers: {
            api_key: 'raw_header_api_key_value',
          },
        },
        counter,
      )
      const redactedStr = JSON.stringify(redacted)
      expect(counter.count).toBe(5)
      expect(redactedStr).not.toContain('Bearer')
      expect(redactedStr).not.toContain('tok_abc123xyz')
      expect(redactedStr).not.toContain('eyJhbGci')
      expect(redactedStr).not.toContain(fakeApiKey)
      expect(redactedStr).not.toContain('aisaas_session=')
      expect(redactedStr).not.toContain('sess_cookie_999')
      expect(redactedStr).not.toContain('raw_header_api_key_value')
    })

    it('hardens sanitizeApiSummaryPayload and redactEvidenceSecrets against prototype pollution, DAG false-circularity, extra secret formats, and top_level_keys collisions', () => {
      const sharedNode = { tier: 'pro', active: true }
      const cyclic: Record<string, unknown> = { name: 'loop' }
      cyclic.self = cyclic
      const protoPayload = JSON.parse(
        '{"ok":true,"top_level_keys":["user_col"],"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"tokens":["t1"],"secrets":{"k":"v"},"cookies":["c1"],"credentials":{"u":"p"},"sessions":["s1"],"api_keys":["k1"],"signing_key":"sig_123","encryption_key":"enc_123","access_key":"acc_123","note":"Basic configuration ok; Authorization: Basic dXNlcjpwYXNz; https://alice:hunter2@api.example.com/v1?token=t123&secret=s456&jwt=j789&code=oauth_999; whsec_abcdef1234567890"}',
      ) as Record<string, unknown>
      protoPayload.left = sharedNode
      protoPayload.right = sharedNode
      protoPayload.cycle = cyclic

      const sanitized = sanitizeApiSummaryPayload(protoPayload)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(sanitized, '__proto__')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(sanitized, 'constructor')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(sanitized, 'prototype')).toBe(false)
      expect(sanitized.left).toEqual({ tier: 'pro', active: true })
      expect(sanitized.right).toEqual({ tier: 'pro', active: true })
      expect((sanitized.cycle as Record<string, unknown>).self).toBe('[Circular]')
      expect(sanitized.payload_top_level_keys).toEqual(['user_col'])
      expect(sanitized.top_level_keys).toContain('ok')
      expect(sanitized.top_level_keys).toContain('top_level_keys')

      const sanitizedStr = JSON.stringify(sanitized)
      expect(sanitizedStr).toContain('Basic configuration ok')
      expect(sanitizedStr).not.toContain('dXNlcjpwYXNz')
      expect(sanitizedStr).not.toContain('hunter2')
      expect(sanitizedStr).not.toContain('t123')
      expect(sanitizedStr).not.toContain('s456')
      expect(sanitizedStr).not.toContain('j789')
      expect(sanitizedStr).not.toContain('oauth_999')
      expect(sanitizedStr).not.toContain('whsec_abcdef1234567890')
      expect(sanitizedStr).not.toContain('sig_123')
      expect(sanitizedStr).not.toContain('enc_123')
      expect(sanitizedStr).not.toContain('acc_123')

      const skLive = `${'sk_'}${'live_'}abcdefghijklmnop123456`
      const skTest = `${'sk_'}${'test_'}abcdefghijklmnop123456`
      const rkLive = `${'rk_'}${'live_'}abcdefghijklmnop123456`
      const whsec = `whsec_1234567890abcdef1234`
      const counter = { count: 0 }
      const rawObj = JSON.parse(
        JSON.stringify({
          cookies: ['a=1', 'b=2'],
          tokens: { primary: 'tok_a' },
          secrets: ['s1'],
          credentials: { user: 'a', pass: 'b' },
          sessions: ['sess-1'],
          api_keys: ['k1'],
          signing_key: 'sign_val',
          encryption_key: 'enc_val',
          access_key: 'acc_val',
          inline: [
            `stripe=${skLive} test=${skTest} restricted=${rkLive} webhook=${whsec}`,
            'Authorization: Basic dXNlcjpwYXNz',
            'https://bob:secretpass@service.example.com/cb?token=qtok&secret=qsec&jwt=qjwt&code=qcode&x-amz-signature=qsig',
            '{"access_token":"json_tok_123","api_key":"json_key_456"}',
          ],
        }),
      ) as Record<string, unknown>
      Object.defineProperty(rawObj, '__proto__', { value: { polluted: true }, enumerable: true })

      const redacted = redactEvidenceSecrets(rawObj, counter) as Record<string, unknown>
      expect(counter.count).toBeGreaterThanOrEqual(18)
      expect(redacted.cookies).toBe('[REDACTED]')
      expect(redacted.tokens).toBe('[REDACTED]')
      expect(redacted.secrets).toBe('[REDACTED]')
      expect(redacted.credentials).toBe('[REDACTED]')
      expect(redacted.sessions).toBe('[REDACTED]')
      expect(redacted.api_keys).toBe('[REDACTED]')
      expect(redacted.signing_key).toBe('[REDACTED]')
      expect(redacted.encryption_key).toBe('[REDACTED]')
      expect(redacted.access_key).toBe('[REDACTED]')
      const redactedOut = JSON.stringify(redacted)
      for (const secretVal of [
        skLive,
        skTest,
        rkLive,
        whsec,
        'dXNlcjpwYXNz',
        'secretpass',
        'qtok',
        'qsec',
        'qjwt',
        'qcode',
        'qsig',
        'json_tok_123',
        'json_key_456',
      ]) {
        expect(redactedOut).not.toContain(secretVal)
      }
    })
  })

  describe('3. probeFourStateInteractionOnPage', () => {
    it('clicks sample preset + primary CTA, samples during_frames, and captures deliverable-root.png in local env', async () => {
      const shotDir = makeTempDir('aisaas-4state-local-')
      const clickedSelectors: string[] = []
      const timeoutsWaited: number[] = []
      let phase: 'empty' | 'sample_loaded' | 'loading' | 'deliverable' = 'empty'
      let duringPollCount = 0

      const mockPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async (ms: number) => {
          timeoutsWaited.push(ms)
          if (phase === 'loading') {
            phase = 'deliverable'
          }
        },
        locator: (selector: string) => ({
          first: () => ({
            click: async () => {
              clickedSelectors.push(selector)
              if (selector.includes('data-sample')) {
                phase = 'sample_loaded'
              } else if (selector.includes('data-primary-cta')) {
                phase = 'loading'
              }
            },
          }),
          click: async () => {
            clickedSelectors.push(selector)
          },
        }),
        evaluate: async () => {
          if (phase === 'empty') {
            return {
              has_primary_form: true,
              primary_form_selector: '#tool-form',
              primary_cta_selector: '[data-primary-cta]',
              sample_button_selector: '[data-sample="saas-msa"]',
              sample_button_text: 'SaaS MSA Redline',
              cta_text: 'Audit Contract Risk',
              visible_microcopy_texts: ['Contract Risk Workbench', 'SaaS MSA Redline', 'Audit Contract Risk'],
            } as any
          }
          duringPollCount += 1
          if (phase === 'loading') {
            return {
              elapsed_ms: 15,
              has_loading_indicator: true,
              loading_text: 'Checking 18 indemnification clauses...',
              cta_disabled: true,
              has_deliverable: false,
              has_error_banner: false,
            } as any
          }
          return {
            elapsed_ms: 140,
            has_loading_indicator: false,
            loading_text: null,
            cta_disabled: false,
            has_deliverable: true,
            has_error_banner: false,
          } as any
        },
        screenshot: async (opts) => {
          writeFileSync(opts.path, DUMMY_PNG_A)
        },
      }

      const probe = await probeFourStateInteractionOnPage({
        page: mockPage,
        route: '/',
        env: 'local',
        screenshotDir: shotDir,
        duringFrameIntervalMs: 120,
        maxDuringFrames: 4,
      })

      expect(probe.interaction_executed).toBe(true)
      expect(probe.verification_status).toBe('passed')
      expect(probe.sample_clicked).toBe(true)
      expect(probe.cta_clicked).toBe(true)
      expect(clickedSelectors).toEqual(['[data-sample="saas-msa"]', '[data-primary-cta]'])
      expect(duringPollCount).toBe(2)
      expect(timeoutsWaited).toEqual([120])
      expect(probe.during_frames).toHaveLength(2)
      expect(probe.saw_loading_feedback).toBe(true)
      expect(probe.saw_cta_disabled_guard).toBe(true)
      expect(probe.deliverable_reached).toBe(true)
      expect(probe.error_banner_reached).toBe(false)
      expect(probe.false_ready_detected).toBe(false)
      expect(probe.t_action_to_feedback_ms).toBe(15)
      expect(probe.t_action_to_deliverable_ms).toBe(140)
      expect(probe.slop_microcopy_findings).toHaveLength(0)

      const expectedDeliverableShot = join(shotDir, 'deliverable-root.png')
      expect(probe.deliverable_screenshot_path).toBe(expectedDeliverableShot)
      expect(existsSync(expectedDeliverableShot)).toBe(true)
    })

    it('halts safely with PROD_GUARD_STOPPED (unverified) on production without clicking sample or CTA', async () => {
      const clickedSelectors: string[] = []

      const mockProdPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        locator: (selector: string) => ({
          click: async () => {
            clickedSelectors.push(selector)
          },
        }),
        evaluate: async () =>
          ({
            has_primary_form: true,
            primary_form_selector: '#tool-form',
            primary_cta_selector: '[data-primary-cta]',
            sample_button_selector: '[data-sample="msa"]',
            visible_microcopy_texts: ['Submit', 'Audit Contract Risk'],
          }) as any,
        screenshot: async () => {},
      }

      const probe = await probeFourStateInteractionOnPage({
        page: mockProdPage,
        route: '/',
        env: 'production',
      })

      expect(probe.interaction_executed).toBe(false)
      expect(probe.verification_status).toBe('unverified')
      expect(probe.skipped_reason).toBe('PROD_GUARD_STOPPED')
      expect(probe.sample_clicked).toBe(false)
      expect(probe.cta_clicked).toBe(false)
      expect(clickedSelectors).toHaveLength(0)
      expect(probe.slop_microcopy_findings).toHaveLength(1)
      expect(probe.slop_microcopy_findings[0]?.matched_term).toBe('submit')
    })

    it('flags false_ready_detected when loading spinner remains stuck or CTA response is completely dead', async () => {
      const stuckPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async () => {},
        locator: () => ({
          click: async () => {},
        }),
        evaluate: (() => {
          let callIdx = 0
          return async () => {
            callIdx += 1
            if (callIdx === 1) {
              return {
                has_primary_form: true,
                primary_form_selector: '#tool-form',
                primary_cta_selector: '[data-primary-cta]',
                sample_button_selector: '[data-sample="demo"]',
                visible_microcopy_texts: ['Run Audit'],
              } as any
            }
            return {
              elapsed_ms: callIdx * 50,
              has_loading_indicator: true,
              loading_text: 'Still spinning forever...',
              cta_disabled: true,
              has_deliverable: true,
              has_error_banner: false,
            } as any
          }
        })(),
        screenshot: async () => {},
      }

      const stuckRes = await probeFourStateInteractionOnPage({
        page: stuckPage,
        route: '/',
        env: 'sandbox',
        maxDuringFrames: 3,
        duringFrameIntervalMs: 10,
      })
      expect(stuckRes.interaction_executed).toBe(true)
      expect(stuckRes.false_ready_detected).toBe(true)
      expect(stuckRes.verification_status).toBe('failed')
      expect(stuckRes.during_frames).toHaveLength(3)
    })

    it('returns not_evaluated when page has no primary workbench form or sample preset button', async () => {
      const mockStaticPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        evaluate: async () =>
          ({
            has_primary_form: false,
            primary_form_selector: null,
            primary_cta_selector: null,
            sample_button_selector: null,
            visible_microcopy_texts: ['Privacy Policy'],
          }) as any,
        screenshot: async () => {},
      }

      const probe = await probeFourStateInteractionOnPage({
        page: mockStaticPage,
        route: '/privacy',
        env: 'local',
      })

      expect(probe.interaction_executed).toBe(false)
      expect(probe.verification_status).toBe('not_evaluated')
      expect(probe.skipped_reason).toBe('NO_INTERACTIVE_WORKBENCH')
    })

    it('gives default loading flows up to 48 frames (~12s) while fast-failing dead CTAs at 6 frames, and exempts Input/Output/Result headings & tabs', async () => {
      // 1. Slow AI loading reaching deliverable on frame 10 succeeds under default maxDuringFrames (48)
      let slowCall = 0
      const slowWaits: number[] = []
      const slowPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async (ms: number) => {
          slowWaits.push(ms)
        },
        locator: () => ({ click: async () => {} }),
        evaluate: async <T = unknown>() => {
          slowCall += 1
          if (slowCall === 1) {
            return {
              has_primary_form: true,
              primary_form_selector: '#tool-form',
              primary_cta_selector: '[id=":r1:"]',
              sample_button_selector: '[data-sample="demo"]',
              visible_microcopy_texts: ['Audit Contract Risk'],
              heading_or_tab_texts: ['Input', 'Output', 'Result'],
            } as T
          }
          const frameIdx = slowCall - 2
          if (frameIdx < 10) {
            return {
              elapsed_ms: frameIdx * 250,
              has_loading_indicator: true,
              loading_text: 'Analyzing...',
              cta_disabled: true,
              has_deliverable: false,
              has_error_banner: false,
            } as T
          }
          return {
            elapsed_ms: frameIdx * 250,
            has_loading_indicator: false,
            loading_text: null,
            cta_disabled: false,
            has_deliverable: true,
            has_error_banner: false,
          } as T
        },
        screenshot: async () => {},
      }

      const slowProbe = await probeFourStateInteractionOnPage({
        page: slowPage,
        route: '/',
        env: 'local',
      })
      expect(slowProbe.verification_status).toBe('passed')
      expect(slowProbe.deliverable_reached).toBe(true)
      expect(slowProbe.during_frames).toHaveLength(11)
      expect(slowWaits[0]).toBe(250)
      // Developer tool Input/Output/Result headings/tabs must NOT trigger P1 slop findings
      expect(slowProbe.slop_microcopy_findings).toEqual([])

      // 2. Dead CTA fast-fails after 6 frames (frameIndex >= 5) instead of waiting 48 frames
      let deadCall = 0
      const deadPage: PlaywrightPageLike = {
        on: () => {},
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async () => {},
        locator: () => ({ click: async () => {} }),
        evaluate: async <T = unknown>() => {
          deadCall += 1
          if (deadCall === 1) {
            return {
              has_primary_form: true,
              primary_form_selector: '#tool-form',
              primary_cta_selector: '[id=":r2:"]',
              sample_button_selector: '[data-sample="demo"]',
              visible_microcopy_texts: ['Run Diff'],
              heading_or_tab_texts: ['Input', 'Lorem ipsum placeholder'],
            } as T
          }
          return {
            elapsed_ms: (deadCall - 2) * 250,
            has_loading_indicator: false,
            loading_text: null,
            cta_disabled: false,
            has_deliverable: false,
            has_error_banner: false,
          } as T
        },
        screenshot: async () => {},
      }

      const deadProbe = await probeFourStateInteractionOnPage({
        page: deadPage,
        route: '/',
        env: 'local',
      })
      expect(deadProbe.verification_status).toBe('failed')
      expect(deadProbe.false_ready_detected).toBe(true)
      expect(deadProbe.during_frames).toHaveLength(6)
      // Heading with 'Lorem ipsum' IS still flagged while 'Input' is exempt
      expect(deadProbe.slop_microcopy_findings).toHaveLength(1)
      expect(deadProbe.slop_microcopy_findings[0]?.matched_term).toBe('lorem ipsum')
    })

    it('escapes React useId (:r1:) via [id=":r1:"] selector and checks ancestor visibility inside real DOM scan', async () => {
      const { JSDOM } = await import('jsdom')
      const dom = new JSDOM(`<!doctype html><html><body>
        <main>
          <div id="hidden-parent" style="display:none"><button id="hidden-cta" data-primary-cta>Hidden Submit</button></div>
          <form id="tool-form">
            <h3>Input</h3>
            <h3>Output</h3>
            <button role="tab">Result</button>
            <button type="button" id=":r0:" data-sample="msa">Load MSA Sample</button>
            <button type="submit" id=":r1:" data-primary-cta>Audit Contract Risk<style>.x{color:red}</style></button>
          </form>
        </main>
      </body></html>`)

      const origDoc = globalThis.document
      const origWin = globalThis.window
      const origGetRect = dom.window.Element.prototype.getBoundingClientRect
      dom.window.Element.prototype.getBoundingClientRect = function () {
        return {
          left: 0,
          top: 0,
          right: 120,
          bottom: 40,
          width: 120,
          height: 40,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      ;(globalThis as unknown as { document: Document }).document = dom.window.document
      ;(globalThis as unknown as { window: Window }).window = dom.window as unknown as Window

      const clickedSelectors: string[] = []
      try {
        const realDomPage: PlaywrightPageLike = {
          on: () => {},
          goto: async () => ({ status: () => 200 }),
          locator: (sel: string) => ({
            click: async () => {
              clickedSelectors.push(sel)
            },
          }),
          evaluate: async <T = unknown, A = unknown>(fn: (arg: A) => T, arg?: A) => fn(arg as A),
          screenshot: async () => {},
        }

        const res = await probeFourStateInteractionOnPage({
          page: realDomPage,
          route: '/',
          env: 'production',
        })
        expect(res.skipped_reason).toBe('PROD_GUARD_STOPPED')
        expect(res.empty_state.sample_button_selector).toBe('[id=":r0:"]')
        expect(res.empty_state.primary_cta_selector).toBe('[id=":r1:"]')
        expect(res.slop_microcopy_findings).toEqual([])
        expect(clickedSelectors).toEqual([])
      } finally {
        dom.window.Element.prototype.getBoundingClientRect = origGetRect
        ;(globalThis as unknown as { document: unknown }).document = origDoc
        ;(globalThis as unknown as { window: unknown }).window = origWin
      }
    })
  })

  describe('4. Sealed Evidence Bundle & Offline Multi-Round Reevaluation', () => {
    const makeHealthyDesktopSnapshot = (pathHeaderLeft = 80): VisualLayoutDomSnapshot => ({
      viewport: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      documentClientWidth: 1280,
      headerGeometry: {
        brand_left_px: pathHeaderLeft,
        nav_left_px: 420,
        header_height_px: 52,
        container_max_width: '1280px',
      },
      shellGeometry: {
        main_left_px: 80,
        main_width_px: 1120,
        main_max_width: '1280px',
        aside_present: false,
        aside_left_px: null,
        aside_width_px: null,
        footer_left_px: 80,
        footer_width_px: 1120,
        header_container_max_width: '1280px',
      },
      contrastElements: [
        {
          selector: 'button.primary-cta',
          text: 'Audit Contract Risk',
          color: '#ffffff',
          backgroundColor: '#09090b',
        },
      ],
    })

    const makeHealthyZeroJsSnapshot = (path: string): ZeroJsDomSnapshot => ({
      path,
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      documentClientWidth: 1280,
      hasStylesheets: true,
      headerExists: true,
      headerHeight: 52,
      headerOverflowPx: 0,
      rawTextLength: 220,
      styledElementCount: 18,
      hasSsrShell: true,
    })

    it('seals self-contained bundle, runs multiple non-overwriting offline reevaluations, compares outcomes, and blocks tampered/deleted PNGs', () => {
      const extShotsDir = makeTempDir('aisaas-ext-shots-')
      const bundleDir = makeTempDir('aisaas-sealed-bundle-')

      const desktopLandingPng = join(extShotsDir, 'desktop-root.png')
      const deliverablePng = join(extShotsDir, 'deliverable-root.png')
      writeFileSync(desktopLandingPng, DUMMY_PNG_A)
      writeFileSync(deliverablePng, DUMMY_PNG_B)

      const written = writeWalkthroughEvidenceBundle({
        bundleDir,
        bundleId: 'bundle-contract-001',
        projectId: 'proj_contract_guard',
        env: 'sandbox',
        targetUrl: 'https://contract-guard-sandbox.example.workers.dev?api_key=leak_me_not',
        commitSha: 'a1b2c3d4e5f6',
        buildDigest: 'sha256:build123',
        appGraphDigest: 'sha256:graph456',
        pages: [
          {
            path: '/',
            role: 'public',
            url: 'https://contract-guard-sandbox.example.workers.dev/',
            status: 200,
            cls_score: 0.07,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            desktop_snapshot: makeHealthyDesktopSnapshot(80),
            zero_js_snapshot: makeHealthyZeroJsSnapshot('/'),
            screenshots: [
              { viewport: '1280x800', state: 'landing', file_path: desktopLandingPng },
              { viewport: '1280x800', state: 'deliverable', file_path: deliverablePng },
            ],
          },
          {
            path: '/pricing',
            role: 'public',
            url: 'https://contract-guard-sandbox.example.workers.dev/pricing',
            status: 200,
            cls_score: 0.02,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            desktop_snapshot: makeHealthyDesktopSnapshot(80),
            zero_js_snapshot: makeHealthyZeroJsSnapshot('/pricing'),
          },
        ],
      })

      expect(written.manifest.schema_version).toBe(CAPTURE_MANIFEST_SCHEMA)
      expect(existsSync(written.manifest_path)).toBe(true)
      expect(existsSync(written.blind_review_packet_path)).toBe(true)
      expect(written.manifest.redactions_count).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(written.manifest)).not.toContain('leak_me_not')

      // External screenshots were copied inside <bundleDir>/screenshots/ for immutability
      expect(written.manifest.artifacts).toHaveLength(2)
      for (const art of written.manifest.artifacts) {
        expect(art.rel_path.startsWith('screenshots/')).toBe(true)
        expect(art.sha256).toMatch(/^[a-f0-9]{64}$/)
        expect(art.bytes).toBeGreaterThan(0)
        expect(existsSync(join(bundleDir, art.rel_path))).toBe(true)
      }

      // Blind review packet strips commit_sha, build_digest, app_graph_digest, project_id, and source paths
      const packetRaw = readFileSync(written.blind_review_packet_path, 'utf8')
      expect(written.blind_review_packet.schema_version).toBe(BLIND_REVIEW_PACKET_SCHEMA)
      expect(written.blind_review_packet.required_8_dimensions).toEqual(REQUIRED_BLIND_CRITIQUE_DIMENSIONS)
      expect(packetRaw).not.toContain('a1b2c3d4e5f6')
      expect(packetRaw).not.toContain('sha256:build123')
      expect(packetRaw).not.toContain('sha256:graph456')
      expect(packetRaw).not.toContain('proj_contract_guard')
      expect(packetRaw).not.toContain(extShotsDir)

      // Evaluation 1 (default CLS threshold 0.10 -> passed)
      const evalPass = reevaluateWalkthroughEvidenceBundle({ bundleDir })
      expect(evalPass.integrity_verified).toBe(true)
      expect(evalPass.verdict).toBe('passed')
      expect(evalPass.verification_status).toBe('passed')
      expect(evalPass.failures).toHaveLength(0)
      expect(existsSync(evalPass.evaluation_path)).toBe(true)

      // Evaluation 2 (stricter CLS threshold 0.05 -> catches `/` cls_score=0.07 without overwriting eval 1!)
      const evalStrictCls = reevaluateWalkthroughEvidenceBundle({
        bundleDir,
        clsThreshold: 0.05,
      })
      expect(evalStrictCls.integrity_verified).toBe(true)
      expect(evalStrictCls.verdict).toBe('failed')
      expect(evalStrictCls.verification_status).toBe('failed')
      expect(evalStrictCls.evaluation_id).not.toBe(evalPass.evaluation_id)
      expect(existsSync(evalPass.evaluation_path)).toBe(true)
      expect(existsSync(evalStrictCls.evaluation_path)).toBe(true)

      const evalFiles = readdirSync(join(bundleDir, 'evaluations')).filter((f) => f.endsWith('.json'))
      expect(evalFiles).toHaveLength(2)

      // Compare evaluations on the exact same bundle
      const regressedCmp = compareBundleEvaluations(evalPass, evalStrictCls)
      expect(regressedCmp.outcome).toBe('regressed')
      expect(regressedCmp.verdict_changed).toBe(true)
      expect(regressedCmp.new_failures).toHaveLength(1)
      expect(regressedCmp.resolved_failures).toHaveLength(0)

      const improvedCmp = compareBundleEvaluations(evalStrictCls, evalPass)
      expect(improvedCmp.outcome).toBe('improved')
      expect(improvedCmp.verdict_changed).toBe(true)
      expect(improvedCmp.resolved_failures).toHaveLength(1)
      expect(improvedCmp.new_failures).toHaveLength(0)

      // Cross-bundle comparison must throw
      expect(() =>
        compareBundleEvaluations(evalPass, { ...evalStrictCls, bundle_id: 'bundle-other-999' }),
      ).toThrow(/Cross-bundle/i)

      // Tamper with one screenshot PNG -> must return BUNDLE_INTEGRITY_UNVERIFIED + inconclusive
      const firstCopiedShot = join(bundleDir, written.manifest.artifacts[0]!.rel_path)
      writeFileSync(firstCopiedShot, Buffer.from('corrupted-png-bytes'))

      const evalTampered = reevaluateWalkthroughEvidenceBundle({ bundleDir })
      expect(evalTampered.integrity_verified).toBe(false)
      expect(evalTampered.verification_status).toBe('unverified')
      expect(evalTampered.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
      expect(evalTampered.verdict).toBe('inconclusive')

      // Delete the screenshot PNG -> must also return BUNDLE_INTEGRITY_UNVERIFIED + inconclusive
      unlinkSync(firstCopiedShot)
      const evalDeleted = reevaluateWalkthroughEvidenceBundle({ bundleDir })
      expect(evalDeleted.integrity_verified).toBe(false)
      expect(evalDeleted.verification_status).toBe('unverified')
      expect(evalDeleted.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
      expect(evalDeleted.verdict).toBe('inconclusive')

      // All 4 evaluations coexist in evaluations/ without overwriting
      expect(readdirSync(join(bundleDir, 'evaluations')).filter((f) => f.endsWith('.json'))).toHaveLength(4)
    })

    it('re-evaluates visual layout, cross-route header shifts, zero-JS FOUC, and 4-state slop microcopy offline', () => {
      const bundleDir = makeTempDir('aisaas-offline-rules-')
      const shotPath = join(bundleDir, 'landing.png')
      writeFileSync(shotPath, DUMMY_PNG_A)

      writeWalkthroughEvidenceBundle({
        bundleDir,
        bundleId: 'bundle-layout-defects',
        projectId: 'proj_defects',
        env: 'sandbox',
        targetUrl: 'https://defects-sandbox.example.workers.dev',
        pages: [
          {
            path: '/',
            url: 'https://defects-sandbox.example.workers.dev/',
            status: 200,
            cls_score: 0.01,
            console_errors: ['Uncaught TypeError: cannot read properties of null'],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            desktop_snapshot: makeHealthyDesktopSnapshot(80),
            zero_js_snapshot: {
              ...makeHealthyZeroJsSnapshot('/'),
              hasStylesheets: false,
              styledElementCount: 0,
              rawTextLength: 300,
            },
            four_state_probe: {
              route: '/',
              env: 'sandbox',
              interaction_executed: false,
              verification_status: 'not_evaluated',
              empty_state: {
                has_primary_form: true,
                primary_form_selector: '#tool-form',
                primary_cta_selector: 'form button[type="submit"]',
                sample_button_selector: null,
                sample_button_text: null,
                cta_text: 'Submit',
                visible_microcopy_texts: ['Submit'],
              },
              slop_microcopy_findings: detectSlopMicrocopy(['Submit']),
              sample_clicked: false,
              cta_clicked: false,
              during_frames: [],
              saw_loading_feedback: false,
              saw_cta_disabled_guard: false,
              deliverable_reached: false,
              error_banner_reached: false,
              false_ready_detected: false,
              t_action_to_feedback_ms: null,
              t_action_to_deliverable_ms: null,
            },
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: shotPath }],
          },
          {
            path: '/pricing',
            url: 'https://defects-sandbox.example.workers.dev/pricing',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            // Shifted brand_left_px (80 -> 140) triggers visual.cross_route_header_shift
            desktop_snapshot: makeHealthyDesktopSnapshot(140),
          },
        ],
      })

      const res = reevaluateWalkthroughEvidenceBundle({ bundleDir })
      expect(res.integrity_verified).toBe(true)
      expect(res.verdict).toBe('failed')
      expect(res.verification_status).toBe('failed')
      expect(res.failures.some((f) => f.includes('Console error'))).toBe(true)
      expect(res.failures.some((f) => f.includes('Zero-JS pre-hydration FOUC'))).toBe(true)
      expect(res.failures.some((f) => f.includes('Slop microcopy'))).toBe(true)
      expect(res.failures.some((f) => f.includes('Cross-route header alignment shift'))).toBe(true)
    })

    it('blocks path traversal, symlinks, symlinked evaluations dir, and invalid evaluationIds without hashing outside files', () => {
      const outsideDir = makeTempDir('aisaas-outside-secret-')
      const outsideSecret = join(outsideDir, 'secret-outside.png')
      writeFileSync(outsideSecret, Buffer.from('TOP_SECRET_OUTSIDE_CONTENT'))
      const outsideSha = createHash('sha256').update(Buffer.from('TOP_SECRET_OUTSIDE_CONTENT')).digest('hex')

      // 1. Path traversal rel_path escaping bundleDir -> rejected as BUNDLE_INTEGRITY_UNVERIFIED even with matching SHA-256
      const bundleTraversal = makeTempDir('aisaas-bundle-traversal-')
      const validShot = join(bundleTraversal, 'screenshots', '..foo.png')
      mkdirSync(join(bundleTraversal, 'screenshots'), { recursive: true })
      writeFileSync(validShot, DUMMY_PNG_A)

      const { manifest_path: traversalManifestPath, manifest: traversalManifest } = writeWalkthroughEvidenceBundle({
        bundleDir: bundleTraversal,
        bundleId: 'bundle-traversal-test',
        projectId: 'proj_sec',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: validShot }],
          },
        ],
      })
      // In-bundle file named "..foo.png" must NOT be falsely rejected as outside!
      expect(reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal }).verdict).toBe('passed')

      // Tamper manifest with ../ path traversal pointing to outsideSecret
      const tamperedTraversal = {
        ...traversalManifest,
        artifacts: [
          {
            ...traversalManifest.artifacts[0]!,
            rel_path: `../${outsideDir.split('/').pop()}/secret-outside.png`,
            sha256: outsideSha,
            bytes: Buffer.byteLength('TOP_SECRET_OUTSIDE_CONTENT'),
          },
        ],
      }
      writeFileSync(traversalManifestPath, JSON.stringify(tamperedTraversal, null, 2))
      const traversalRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal })
      expect(traversalRes.integrity_verified).toBe(false)
      expect(traversalRes.verdict).toBe('inconclusive')
      expect(traversalRes.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
      expect(traversalRes.integrity_errors.join(' ')).toMatch(/escapes bundle directory/i)

      // 2. Absolute path artifact -> rejected
      writeFileSync(
        traversalManifestPath,
        JSON.stringify({
          ...traversalManifest,
          artifacts: [{ ...traversalManifest.artifacts[0]!, rel_path: outsideSecret, sha256: outsideSha }],
        }),
      )
      const absRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal })
      expect(absRes.integrity_verified).toBe(false)
      expect(absRes.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')

      // 3. Symlink inside bundleDir pointing to outsideSecret -> rejected without hashing
      const symlinkPath = join(bundleTraversal, 'screenshots', 'evil-link.png')
      symlinkSync(outsideSecret, symlinkPath)
      writeFileSync(
        traversalManifestPath,
        JSON.stringify({
          ...traversalManifest,
          artifacts: [
            {
              ...traversalManifest.artifacts[0]!,
              rel_path: 'screenshots/evil-link.png',
              sha256: outsideSha,
              bytes: Buffer.byteLength('TOP_SECRET_OUTSIDE_CONTENT'),
            },
          ],
        }),
      )
      const symlinkRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal })
      expect(symlinkRes.integrity_verified).toBe(false)
      expect(symlinkRes.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
      expect(symlinkRes.integrity_errors.join(' ')).toMatch(/Symlink screenshot artifact is forbidden/i)

      // 4. Invalid evaluationId (traversal / dotfile) throws
      expect(() =>
        reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal, evaluationId: '../pwn' }),
      ).toThrow(/Invalid evaluationId/i)
      expect(() =>
        reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleTraversal, evaluationId: '.hidden' }),
      ).toThrow(/Invalid evaluationId/i)

      // 5. Symlinked evaluations/ directory throws instead of writing outside bundleDir
      const bundleEvalLink = makeTempDir('aisaas-bundle-evallink-')
      symlinkSync(outsideDir, join(bundleEvalLink, 'evaluations'))
      expect(() => reevaluateWalkthroughEvidenceBundle({ bundleDir: bundleEvalLink })).toThrow(
        /symlinked evaluations directory/i,
      )
    })

    it('prevents screenshot collisions with in-bundle shots, sanitizes blind packet paths, and enforces empty-pages/probe/prod-guard reeval fidelity', () => {
      // 1. Screenshot collision protection: external desktop.png must NOT overwrite existing in-bundle screenshots/desktop.png
      const extDir = makeTempDir('aisaas-collide-ext-')
      const bundleDir = makeTempDir('aisaas-collide-bundle-')
      mkdirSync(join(bundleDir, 'screenshots'), { recursive: true })
      const inBundleShot = join(bundleDir, 'screenshots', 'desktop.png')
      const extShot = join(extDir, 'desktop.png')
      writeFileSync(inBundleShot, DUMMY_PNG_A)
      writeFileSync(extShot, DUMMY_PNG_B)

      const written = writeWalkthroughEvidenceBundle({
        bundleDir,
        bundleId: 'bundle-collision-safe',
        projectId: 'proj_col',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [
              { viewport: '1280x800', state: 'landing', file_path: extShot },
              { viewport: '1280x800', state: 'deliverable', file_path: inBundleShot },
            ],
          },
        ],
      })
      // In-bundle file must remain DUMMY_PNG_A untouched; external copy gets disambiguated desktop-2.png
      expect(readFileSync(inBundleShot).equals(DUMMY_PNG_A)).toBe(true)
      expect(written.manifest.artifacts.map((a) => a.rel_path).sort()).toEqual([
        'screenshots/desktop-2.png',
        'screenshots/desktop.png',
      ])
      expect(reevaluateWalkthroughEvidenceBundle({ bundleDir }).verdict).toBe('passed')

      // 2. Blind packet strips ../ traversal paths when copyScreenshots === false
      const noCopyBundle = makeTempDir('aisaas-nocopy-bundle-')
      const noCopyRes = writeWalkthroughEvidenceBundle({
        bundleDir: noCopyBundle,
        projectId: 'proj_nocopy',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        copyScreenshots: false,
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: extShot }],
          },
        ],
      })
      expect(noCopyRes.blind_review_packet.artifacts[0]?.rel_path).toBe('desktop.png')
      expect(JSON.stringify(noCopyRes.blind_review_packet)).not.toContain('../')
      expect(JSON.stringify(noCopyRes.blind_review_packet)).not.toContain(extDir)

      // 3. Empty pages: [] or non-object pages: [null] -> BUNDLE_INTEGRITY_UNVERIFIED (never passed!)
      const emptyPagesBundle = makeTempDir('aisaas-empty-pages-')
      const dummyShot = join(emptyPagesBundle, 'shot.png')
      writeFileSync(dummyShot, DUMMY_PNG_A)
      const { manifest_path: emptyManifestPath, manifest: baseManifest } = writeWalkthroughEvidenceBundle({
        bundleDir: emptyPagesBundle,
        projectId: 'proj_empty',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: dummyShot }],
          },
        ],
      })
      writeFileSync(emptyManifestPath, JSON.stringify({ ...baseManifest, pages: [] }))
      const emptyRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: emptyPagesBundle })
      expect(emptyRes.verdict).toBe('inconclusive')
      expect(emptyRes.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')

      writeFileSync(emptyManifestPath, JSON.stringify({ ...baseManifest, pages: [null] }))
      const nullPageRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: emptyPagesBundle })
      expect(nullPageRes.verdict).toBe('inconclusive')
      expect(nullPageRes.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')

      // 4. Reeval fails on empty_hero_probe dead_click, hidden_override_selectors, non_browser_failures, and CTA_CLICK_FAILED
      const fidelityBundle = makeTempDir('aisaas-fidelity-fail-')
      const fShot = join(fidelityBundle, 'landing.png')
      writeFileSync(fShot, DUMMY_PNG_A)
      writeWalkthroughEvidenceBundle({
        bundleDir: fidelityBundle,
        projectId: 'proj_fid',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        non_browser_failures: ['Pricing parity mismatch on /pricing'],
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            empty_hero_probe: {
              detected_hero_form: true,
              cta_selector: '#hero-submit',
              clicked: true,
              inline_validation_detected: false,
              api_request_count: 0,
              dom_mutation_count: 0,
              dead_click: true,
            },
            hidden_override_selectors: ['.hidden-override-banner'],
            four_state_probe: {
              route: '/',
              env: 'sandbox',
              interaction_executed: false,
              verification_status: 'failed',
              skipped_reason: 'CTA_CLICK_FAILED',
              empty_state: {
                has_primary_form: true,
                primary_form_selector: '#tool-form',
                primary_cta_selector: '#cta',
                sample_button_selector: '[data-sample]',
                sample_button_text: 'Try Sample',
                cta_text: 'Run Audit',
                visible_microcopy_texts: ['Run Audit'],
              },
              slop_microcopy_findings: [],
              sample_clicked: true,
              cta_clicked: false,
              during_frames: [],
              saw_loading_feedback: false,
              saw_cta_disabled_guard: false,
              deliverable_reached: false,
              error_banner_reached: false,
              false_ready_detected: false,
              t_action_to_feedback_ms: null,
              t_action_to_deliverable_ms: null,
            },
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: fShot }],
          },
        ],
      })
      const fidRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: fidelityBundle })
      expect(fidRes.verdict).toBe('failed')
      expect(fidRes.failures.some((f) => f.includes('Empty hero submit probe detected dead click'))).toBe(true)
      expect(fidRes.failures.some((f) => f.includes('Hidden override selectors'))).toBe(true)
      expect(fidRes.failures.some((f) => f.includes('Pricing parity mismatch'))).toBe(true)
      expect(fidRes.failures.some((f) => f.includes('CTA_CLICK_FAILED'))).toBe(true)

      // 5. PROD_GUARD_STOPPED on four_state_probe or manifest.prod_guard_stops -> inconclusive/unverified (never passed!)
      const prodGuardBundle = makeTempDir('aisaas-prodguard-bundle-')
      const pgShot = join(prodGuardBundle, 'landing.png')
      writeFileSync(pgShot, DUMMY_PNG_A)
      writeWalkthroughEvidenceBundle({
        bundleDir: prodGuardBundle,
        projectId: 'proj_pg',
        env: 'production',
        targetUrl: 'https://prod.example.com',
        prod_guard_stops: [{ id: 'j_checkout', detail: 'Stopped billing checkout in prod' }],
        pages: [
          {
            path: '/',
            url: 'https://prod.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: pgShot }],
          },
        ],
      })
      const pgRes = reevaluateWalkthroughEvidenceBundle({ bundleDir: prodGuardBundle })
      expect(pgRes.integrity_verified).toBe(true)
      expect(pgRes.verdict).toBe('inconclusive')
      expect(pgRes.verification_status).toBe('unverified')
      expect(pgRes.reason_code).toBe('PROD_GUARD_STOPPED')
    })
  })

  describe('5. validateBlindCritiqueReceipt (Author Self-Review & 8-Dim Evidence Gate)', () => {
    it('blocks same-session author self-review, numeric scores without artifact hash/evidence, and < 4/5 scores', () => {
      const bundleDir = makeTempDir('aisaas-blind-critique-')
      const landingShot = join(bundleDir, 'desktop-root.png')
      writeFileSync(landingShot, DUMMY_PNG_A)

      const { manifest } = writeWalkthroughEvidenceBundle({
        bundleDir,
        bundleId: 'bundle-blind-001',
        projectId: 'proj_blind',
        env: 'sandbox',
        targetUrl: 'https://sandbox.example.com',
        pages: [
          {
            path: '/',
            url: 'https://sandbox.example.com/',
            status: 200,
            cls_score: 0.01,
            console_errors: [],
            page_errors: [],
            failed_requests: [],
            csp_violations: [],
            screenshots: [{ viewport: '1280x800', state: 'landing', file_path: landingShot }],
          },
        ],
      })

      const artSha = manifest.artifacts[0]!.sha256
      const artRelPath = manifest.artifacts[0]!.rel_path

      const buildValidReceipt = (overrides?: Partial<BlindCritiqueReceipt>): BlindCritiqueReceipt => ({
        bundle_id: manifest.bundle_id,
        reviewer_session_id: 'sess-independent-critic-02',
        reviewer_agent_id: 'agent-blind-reviewer',
        dimensions: REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dim, idx) => ({
          dimension_id: dim,
          score: 4 + (idx % 2),
          artifact_ref: idx % 2 === 0 ? artSha : artRelPath,
          observed_evidence: `Verified ${dim} on captured 1280x800 workbench PNG with crisp hierarchy and zero overlap.`,
        })),
        ...overrides,
      })

      // 1. Same-session or same-agent author self-review -> AUTHOR_SELF_REVIEW_FORBIDDEN
      const selfReviewRes = validateBlindCritiqueReceipt(
        buildValidReceipt({ reviewer_session_id: 'sess-author-01' }),
        manifest,
        { authorSessionId: 'sess-author-01' },
      )
      expect(selfReviewRes.passed).toBe(false)
      expect(selfReviewRes.valid).toBe(false)
      expect(selfReviewRes.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')

      const selfAgentRes = validateBlindCritiqueReceipt(
        buildValidReceipt({ reviewer_agent_id: 'agent-author-main' }),
        manifest,
        { authorAgentId: 'agent-author-main' },
      )
      expect(selfAgentRes.passed).toBe(false)
      expect(selfAgentRes.valid).toBe(false)
      expect(selfAgentRes.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')

      // 1b. Missing reviewer identity or case-variant self-review -> AUTHOR_SELF_REVIEW_FORBIDDEN
      const missingSessionRes = validateBlindCritiqueReceipt(
        buildValidReceipt({ reviewer_session_id: undefined }),
        manifest,
        { authorSessionId: 'sess-author-01' },
      )
      expect(missingSessionRes.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')

      const missingAgentRes = validateBlindCritiqueReceipt(
        buildValidReceipt({ reviewer_agent_id: '   ' }),
        manifest,
        { authorAgentId: 'agent-author-main' },
      )
      expect(missingAgentRes.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')

      const caseSelfReviewRes = validateBlindCritiqueReceipt(
        buildValidReceipt({ reviewer_session_id: 'SESS-AUTHOR-01' }),
        manifest,
        { authorSessionId: 'sess-author-01' },
      )
      expect(caseSelfReviewRes.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')

      // 1c. Duplicate dimension_id entries -> rejected instead of first-wins silent ignore
      const validBase = buildValidReceipt()
      const duplicateDimRes = validateBlindCritiqueReceipt(
        {
          ...validBase,
          dimensions: [
            ...validBase.dimensions,
            {
              dimension_id: REQUIRED_BLIND_CRITIQUE_DIMENSIONS[0],
              score: 2,
              artifact_ref: artSha,
              observed_evidence: 'Conflicting duplicate score entry should be rejected cleanly.',
            },
          ],
        },
        manifest,
      )
      expect(duplicateDimRes.valid).toBe(false)
      expect(duplicateDimRes.passed).toBe(false)
      expect(duplicateDimRes.reason_code).toBe('INVALID_DIMENSION_SCORE')
      expect(duplicateDimRes.errors.join(' ')).toMatch(/Duplicate dimension_id/i)

      // 2. Numeric score without real screenshot artifact hash/rel_path -> NUMERIC_SCORE_WITHOUT_EVIDENCE
      const fakeHashReceipt = buildValidReceipt({
        dimensions: REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dim) => ({
          dimension_id: dim,
          score: 5,
          artifact_ref: 'sha256-non-existent-fake-hash',
          observed_evidence: 'Looks super clean and well aligned across the entire viewport.',
        })),
      })
      const fakeHashRes = validateBlindCritiqueReceipt(fakeHashReceipt, manifest, {
        authorSessionId: 'sess-author-01',
      })
      expect(fakeHashRes.passed).toBe(false)
      expect(fakeHashRes.valid).toBe(false)
      expect(fakeHashRes.reason_code).toBe('NUMERIC_SCORE_WITHOUT_EVIDENCE')

      // 2b. Short rubber-stamp observed_evidence (< 12 chars) -> NUMERIC_SCORE_WITHOUT_EVIDENCE
      const shortEvidenceReceipt = buildValidReceipt({
        dimensions: REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dim) => ({
          dimension_id: dim,
          score: 5,
          artifact_ref: artSha,
          observed_evidence: 'Looks good',
        })),
      })
      const shortEvidenceRes = validateBlindCritiqueReceipt(shortEvidenceReceipt, manifest)
      expect(shortEvidenceRes.passed).toBe(false)
      expect(shortEvidenceRes.valid).toBe(false)
      expect(shortEvidenceRes.reason_code).toBe('NUMERIC_SCORE_WITHOUT_EVIDENCE')

      // 3. Any dimension < 4/5 -> passed: false + automatic P1 UI/UX blocking finding
      const lowDimReceipt = buildValidReceipt({
        dimensions: REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dim) => ({
          dimension_id: dim,
          score: dim === 'domain_sample_realism_and_microcopy' ? 3 : 5,
          artifact_ref: artSha,
          observed_evidence:
            dim === 'domain_sample_realism_and_microcopy'
              ? 'Primary button still renders generic Submit text with blank textarea dead-end.'
              : 'Verified commercial-grade typography, 52px header geometry, and clean workbench layout.',
        })),
      })
      const lowDimRes = validateBlindCritiqueReceipt(lowDimReceipt, manifest, {
        authorSessionId: 'sess-author-01',
      })
      expect(lowDimRes.valid).toBe(true)
      expect(lowDimRes.passed).toBe(false)
      expect(lowDimRes.reason_code).toBe('DIMENSION_SCORE_BELOW_THRESHOLD')
      expect(lowDimRes.failing_dimensions).toEqual(['domain_sample_realism_and_microcopy'])
      expect(lowDimRes.p1_blocking_findings).toHaveLength(1)
      expect(lowDimRes.p1_blocking_findings[0]?.severity).toBe('P1')

      // 4. Independent reviewer + all 8 dims >= 4/5 + verified artifact refs -> passed: true
      const passingPacket = buildBlindFirstTimeReviewPacket(manifest)
      expect(passingPacket.required_8_dimensions).toHaveLength(8)
      const passRes = validateBlindCritiqueReceipt(buildValidReceipt(), manifest, {
        authorSessionId: 'sess-author-01',
        authorAgentId: 'agent-builder-01',
      })
      expect(passRes.valid).toBe(true)
      expect(passRes.passed).toBe(true)
      expect(passRes.reason_code).toBe('BLIND_CRITIQUE_PASSED')
      expect(passRes.p1_blocking_findings).toHaveLength(0)
    })
  })
})
