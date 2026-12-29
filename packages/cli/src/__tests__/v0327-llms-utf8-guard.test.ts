import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkMachineAndVerificationEndpoints } from '../services/project/qa/index.js'

describe('UTF-8 charset=utf-8 mojibake guard for /llms.txt and static text assets', () => {
  it('fails /llms.txt containing UTF-8 characters when Content-Type omits charset=utf-8', async () => {
    const mockFetch = (async () =>
      new Response('# Listvaro — Privacy-First Studio · JSON ⇄ CSV\n', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })) as unknown as typeof fetch

    const res = await checkMachineAndVerificationEndpoints('https://example.com', ['/llms.txt'], mockFetch)
    expect(res.passed).toBe(false)
    expect(res.failures[0]).toContain('charset=utf-8')
    expect(res.failures[0]).toContain('mojibake')
  })

  it('passes /llms.txt containing UTF-8 characters when Content-Type includes charset=utf-8', async () => {
    const mockFetch = (async () =>
      new Response('# Listvaro — Privacy-First Studio · JSON ⇄ CSV\n', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })) as unknown as typeof fetch

    const res = await checkMachineAndVerificationEndpoints('https://example.com', ['/llms.txt'], mockFetch)
    expect(res.passed).toBe(true)
    expect(res.failures).toEqual([])
  })

  it('templates/tool-first/server/index.ts wraps ASSETS responses with ensureUtf8ContentType', () => {
    const serverTs = readFileSync(
      resolve(__dirname, '../../../../templates/tool-first/server/index.ts'),
      'utf8',
    )
    expect(serverTs).toContain('export function ensureUtf8ContentType(')
    expect(serverTs).toContain('; charset=utf-8')
  })
})
