import { describe, expect, it } from 'vitest'
import {
  WEB_BOT_AUTH_DIRECTORY_CONTENT_TYPE,
  WEB_BOT_AUTH_DIRECTORY_PATH,
  buildMerchantCrawlerHeaders,
  buildPublicKeyDirectory,
  computeJwkThumbprint,
  createKeyDirectoryResponse,
  importEd25519Jwk,
  parseMerchantCrawlerAuth,
  resolveOriginScopedCrawlerHeaders,
  signWebBotAuthDirectoryResponse,
  signWebBotAuthHeaders,
  verifyWebBotAuthDirectoryResponse,
  verifyWebBotAuthHeaders,
  type Ed25519PrivateJwk,
} from '../web-bot-auth.js'

async function generateTestEd25519Jwk(): Promise<Ed25519PrivateJwk> {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey)
  return {
    kty: 'OKP',
    crv: 'Ed25519',
    d: jwk.d as string,
    x: jwk.x as string,
  }
}

describe('@aisaaskit/kit/web-bot-auth', () => {
  it('computes RFC 7638 JWK thumbprints, imports Ed25519 JWKs, and strips private key d from public directory', async () => {
    const jwk1 = await generateTestEd25519Jwk()
    const jwk2 = await generateTestEd25519Jwk()
    const jwk1Json = JSON.stringify(jwk1)

    const thumbprintFromX = await computeJwkThumbprint(jwk1.x)
    const thumbprintFromObj = await computeJwkThumbprint(jwk1)
    expect(thumbprintFromX).toBe(thumbprintFromObj)
    expect(thumbprintFromX).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const importedSign = await importEd25519Jwk(jwk1Json, 'sign')
    expect(importedSign.usage).toBe('sign')
    expect(importedSign.kid).toBe(thumbprintFromX)
    expect(importedSign.publicJwk).toEqual({
      kty: 'OKP',
      crv: 'Ed25519',
      x: jwk1.x,
      kid: thumbprintFromX,
    })
    expect('d' in importedSign.publicJwk).toBe(false)

    const importedVerify = await importEd25519Jwk(importedSign.publicJwk)
    expect(importedVerify.usage).toBe('verify')
    expect(importedVerify.kid).toBe(thumbprintFromX)

    // Key rotation directory with multiple JWKs strips `d` and deduplicates
    const dir = await buildPublicKeyDirectory([jwk1Json, jwk2, jwk1])
    expect(dir).not.toBeNull()
    expect(dir!.keys).toHaveLength(2)
    for (const k of dir!.keys) {
      expect(k.kty).toBe('OKP')
      expect(k.crv).toBe('Ed25519')
      expect('d' in k).toBe(false)
    }

    // Invalid inputs
    expect(await buildPublicKeyDirectory(undefined)).toBeNull()
    expect(await buildPublicKeyDirectory('{invalid-json')).toBeNull()
    expect(await buildPublicKeyDirectory(JSON.stringify({ kty: 'RSA' }))).toBeNull()
    await expect(importEd25519Jwk({ kty: 'OKP', crv: 'Ed25519', x: jwk1.x }, 'sign')).rejects.toThrow(
      /private coordinate/i,
    )
  })

  it('createKeyDirectoryResponse returns 404 when unconfigured and self-signed RFC 9421 directory when configured', async () => {
    const missing = await createKeyDirectoryResponse({
      requestUrl: `https://bot.example.com${WEB_BOT_AUTH_DIRECTORY_PATH}`,
      privateJwk: undefined,
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')
    expect(await missing.json()).toEqual({ error: 'web_bot_auth_not_configured' })

    const primaryJwk = await generateTestEd25519Jwk()
    const backupJwk = await generateTestEd25519Jwk()
    const requestUrl = `https://crawler.acme.test${WEB_BOT_AUTH_DIRECTORY_PATH}`

    const res = await createKeyDirectoryResponse({
      requestUrl,
      privateJwk: JSON.stringify(primaryJwk),
      additionalJwks: [backupJwk],
      nowSec: 1766700000,
      ttlSec: 3600,
      nonce: 'dir-nonce-abcdef123456',
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(WEB_BOT_AUTH_DIRECTORY_CONTENT_TYPE)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('signature-input')).toContain('tag="http-message-signatures-directory"')
    expect(res.headers.get('signature')).toMatch(/^sig1=:[A-Za-z0-9+/=]+:$/)

    const body = (await res.json()) as { keys: Array<Record<string, unknown>> }
    expect(body.keys).toHaveLength(2)
    expect('d' in body.keys[0]).toBe(false)
    expect('d' in body.keys[1]).toBe(false)

    // Anti-mirroring verification succeeds for authentic host and fails for mirror attacker
    const validSelfSig = await verifyWebBotAuthDirectoryResponse({
      requestUrl,
      headers: res.headers,
      publicJwk: body as { keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string }> },
      nowSec: 1766700100,
    })
    expect(validSelfSig).toBe(true)

    const mirroredSig = await verifyWebBotAuthDirectoryResponse({
      requestUrl: `https://evil-mirror.example${WEB_BOT_AUTH_DIRECTORY_PATH}`,
      headers: res.headers,
      publicJwk: body as { keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string }> },
      nowSec: 1766700100,
    })
    expect(mirroredSig).toBe(false)

    const expiredSig = await verifyWebBotAuthDirectoryResponse({
      requestUrl,
      headers: res.headers,
      publicJwk: body as { keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string }> },
      nowSec: 1766705000,
    })
    expect(expiredSig).toBe(false)

    // Standalone signWebBotAuthDirectoryResponse helper with fresh timestamp verifies using default nowSec
    const freshNowSec = Math.floor(Date.now() / 1000)
    const manualHeaders = await signWebBotAuthDirectoryResponse({
      requestUrl,
      privateJwk: primaryJwk,
      nowSec: freshNowSec,
    })
    expect(manualHeaders).not.toBeNull()
    expect(
      await verifyWebBotAuthDirectoryResponse({
        requestUrl,
        headers: manualHeaders!,
        publicJwk: body.keys[0] as { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string },
      }),
    ).toBe(true)

    // Expired directory signature MUST be rejected by default when nowSec is omitted
    const staleHeaders = await signWebBotAuthDirectoryResponse({
      requestUrl,
      privateJwk: primaryJwk,
      nowSec: 1700000000,
      ttlSec: 60,
    })
    expect(
      await verifyWebBotAuthDirectoryResponse({
        requestUrl,
        headers: staleHeaders!,
        publicJwk: body.keys[0] as { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string },
      }),
    ).toBe(false)
  })

  it('signs and verifies RFC 9421 Web Bot Auth headers with botAuthority or signatureAgentUrl', async () => {
    const privateJwk = await generateTestEd25519Jwk()
    const dir = await buildPublicKeyDirectory(privateJwk)
    expect(dir).not.toBeNull()

    const targetUrl = 'https://merchant.example.com/products.json?limit=10'
    const headers = await signWebBotAuthHeaders({
      url: targetUrl,
      privateJwk,
      botAuthority: 'scanner.acme.test',
      nowSec: 1766700000,
      ttlSec: 300,
      nonce: 'nonce-1234567890abcdef',
    })

    expect(headers).not.toBeNull()
    expect(headers!['Signature-Agent']).toBe(
      '"https://scanner.acme.test/.well-known/http-message-signatures-directory"',
    )
    expect(headers!['Signature-Input']).toMatch(
      /^sig1=\("@authority" "signature-agent"\);created=1766700000;expires=1766700300;keyid="[^"]+";alg="ed25519";nonce="nonce-1234567890abcdef";tag="web-bot-auth"$/,
    )
    expect(headers!.Signature).toMatch(/^sig1=:[A-Za-z0-9+/=]+:$/)

    // Valid verification via directory
    expect(
      await verifyWebBotAuthHeaders({
        url: targetUrl,
        headers: headers!,
        publicJwk: dir!,
        expectedSignatureAgent:
          'https://scanner.acme.test/.well-known/http-message-signatures-directory',
        expectedTag: 'web-bot-auth',
        nowSec: 1766700100,
      }),
    ).toBe(true)

    // Wrong target authority fails
    expect(
      await verifyWebBotAuthHeaders({
        url: 'https://other-host.example.com/products.json',
        headers: headers!,
        publicJwk: dir!.keys[0],
        nowSec: 1766700100,
      }),
    ).toBe(false)

    // Wrong Signature-Agent expectation fails
    expect(
      await verifyWebBotAuthHeaders({
        url: targetUrl,
        headers: headers!,
        publicJwk: dir!.keys[0],
        expectedSignatureAgent: 'https://wrong.example.com/.well-known/http-message-signatures-directory',
        nowSec: 1766700100,
      }),
    ).toBe(false)

    // Expired timestamp fails when nowSec checked explicitly AND by default when nowSec is omitted
    expect(
      await verifyWebBotAuthHeaders({
        url: targetUrl,
        headers: headers!,
        publicJwk: dir!.keys[0],
        nowSec: 1766700999,
      }),
    ).toBe(false)
    expect(
      await verifyWebBotAuthHeaders({
        url: targetUrl,
        headers: headers!,
        publicJwk: dir!.keys[0],
      }),
    ).toBe(false)

    // Fresh signature verifies with default nowSec
    const freshHeaders = await signWebBotAuthHeaders({
      url: targetUrl,
      privateJwk,
      botAuthority: 'scanner.acme.test',
    })
    expect(
      await verifyWebBotAuthHeaders({
        url: targetUrl,
        headers: freshHeaders!,
        publicJwk: dir!,
      }),
    ).toBe(true)

    // Requires either signatureAgentUrl or botAuthority (brand-agnostic, no hardcoded default)
    await expect(
      signWebBotAuthHeaders({
        url: targetUrl,
        privateJwk,
      }),
    ).rejects.toThrow(/signatureAgentUrl|botAuthority/i)

    // Rejects non-HTTPS signatureAgentUrl
    await expect(
      signWebBotAuthHeaders({
        url: targetUrl,
        privateJwk,
        signatureAgentUrl: 'http://insecure.example/.well-known/http-message-signatures-directory',
      }),
    ).rejects.toThrow(/https:\/\//i)
  })

  it('parseMerchantCrawlerAuth validates RFC 9421 headers and resolveOriginScopedCrawlerHeaders prevents cross-origin leakage', () => {
    expect(parseMerchantCrawlerAuth(undefined)).toBeNull()
    expect(parseMerchantCrawlerAuth(null)).toBeNull()
    expect(parseMerchantCrawlerAuth({})).toBeNull()

    const parsed = parseMerchantCrawlerAuth({
      Signature: 'sig1=:dGVzdHNpZw==:',
      'Signature-Input': 'sig1=("@authority" "signature-agent");created=1766700000;tag="web-bot-auth"',
      'Signature-Agent': 'https://merchant.example.com/.well-known/http-message-signatures-directory',
    })
    expect(parsed).toEqual({
      signature: 'sig1=:dGVzdHNpZw==:',
      signatureInput: 'sig1=("@authority" "signature-agent");created=1766700000;tag="web-bot-auth"',
      signatureAgent: '"https://merchant.example.com/.well-known/http-message-signatures-directory"',
    })

    expect(buildMerchantCrawlerHeaders(parsed!)).toEqual({
      Signature: 'sig1=:dGVzdHNpZw==:',
      'Signature-Input': 'sig1=("@authority" "signature-agent");created=1766700000;tag="web-bot-auth"',
      'Signature-Agent': '"https://merchant.example.com/.well-known/http-message-signatures-directory"',
    })

    // Origin scoping: same origin gets merchant headers; redirected cross-origin falls back to bot headers
    const fallbackBotHeaders = {
      Signature: 'sig1=:Ym90U2ln:',
      'Signature-Input': 'sig1=("@authority");created=1766700000',
      'Signature-Agent': '"https://bot.acme.test/.well-known/http-message-signatures-directory"',
    }

    const sameOrigin = resolveOriginScopedCrawlerHeaders({
      targetUrl: 'https://shop.example.com/products.json',
      allowedOrigin: 'https://shop.example.com',
      merchantAuth: parsed,
      fallbackBotHeaders,
    })
    expect(sameOrigin.Signature).toBe('sig1=:dGVzdHNpZw==:')

    const crossOrigin = resolveOriginScopedCrawlerHeaders({
      targetUrl: 'https://cdn-other.example.net/landing',
      allowedOrigin: 'https://shop.example.com',
      merchantAuth: parsed,
      fallbackBotHeaders,
    })
    expect(crossOrigin.Signature).toBe('sig1=:Ym90U2ln:')
    expect(crossOrigin['Signature-Agent']).toBe(fallbackBotHeaders['Signature-Agent'])

    // Validation failures: missing pair, CRLF injection, non-HTTPS agent, malformed signature
    expect(() => parseMerchantCrawlerAuth({ signature: 'sig1=:dGVzdA==:' })).toThrow(
      /both signature and signature_input/i,
    )
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'sig1=:dGVzdA==:\r\nX-Evil: 1',
        signature_input: 'sig1=("@authority");created=1',
      }),
    ).toThrow(/control characters/i)
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'sig1=:dGVzdA==:',
        signature_input: 'sig1=("@authority");created=1',
        signature_agent: 'http://insecure.example/dir',
      }),
    ).toThrow(/https:\/\//i)
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'bad-sig',
        signature_input: 'sig1=("@authority");created=1',
      }),
    ).toThrow(/byte-sequence/i)
  })

  it('P0-4, P1-13 & P2-16: enforces tag/window/keyid, blocks SSRF/opaque origins/RFC8941 injection, floors timestamps, and checks label parity', async () => {
    const privateJwk = await generateTestEd25519Jwk()
    const imported = await importEd25519Jwk(privateJwk, 'sign')
    const nowSec = Math.floor(Date.now() / 1000)

    const signRawBase = async (sigBase: string): Promise<string> => {
      const raw = await crypto.subtle.sign('Ed25519', imported.key, new TextEncoder().encode(sigBase))
      return Buffer.from(raw).toString('base64')
    }

    // P0-4a: Directory response missing `tag` MUST fail even with valid cryptographic signature
    const dirUrl = `https://crawler.acme.test${WEB_BOT_AUTH_DIRECTORY_PATH}`
    const noTagParams = `("@authority";req);alg="ed25519";keyid="${imported.kid}";created=${nowSec};expires=${nowSec + 300}`
    const noTagSig = await signRawBase(
      `"@authority";req: crawler.acme.test\n"@signature-params": ${noTagParams}`,
    )
    expect(
      await verifyWebBotAuthDirectoryResponse({
        requestUrl: dirUrl,
        headers: { 'Signature-Input': `sig1=${noTagParams}`, Signature: `sig1=:${noTagSig}:` },
        publicJwk: imported.publicJwk,
        nowSec,
      }),
    ).toBe(false)

    // P0-4b: Missing expires, missing created, negative created, or created > expires all fail closed
    const badWindows = [
      `("@authority";req);alg="ed25519";keyid="${imported.kid}";tag="http-message-signatures-directory";created=${nowSec}`,
      `("@authority";req);alg="ed25519";keyid="${imported.kid}";tag="http-message-signatures-directory";expires=${nowSec + 300}`,
      `("@authority";req);alg="ed25519";keyid="${imported.kid}";tag="http-message-signatures-directory";created=-10;expires=${nowSec + 300}`,
      `("@authority";req);alg="ed25519";keyid="${imported.kid}";tag="http-message-signatures-directory";created=${nowSec + 100};expires=${nowSec}`,
    ]
    for (const sigParams of badWindows) {
      const sig = await signRawBase(
        `"@authority";req: crawler.acme.test\n"@signature-params": ${sigParams}`,
      )
      expect(
        await verifyWebBotAuthDirectoryResponse({
          requestUrl: dirUrl,
          headers: { 'Signature-Input': `sig1=${sigParams}`, Signature: `sig1=:${sig}:` },
          publicJwk: imported.publicJwk,
          nowSec,
        }),
      ).toBe(false)
    }

    // P0-4c: Key ID mismatch returns false instead of falling back to all directory keys
    const mismatchHeaders = await signWebBotAuthHeaders({
      url: 'https://merchant.example.com/item',
      privateJwk,
      botAuthority: 'scanner.acme.test',
      nowSec,
    })
    expect(
      await verifyWebBotAuthHeaders({
        url: 'https://merchant.example.com/item',
        headers: mismatchHeaders!,
        publicJwk: { ...imported.publicJwk, kid: 'different_kid_1234567890' },
        nowSec,
      }),
    ).toBe(false)

    // P1-13a: resolveOriginScopedCrawlerHeaders rejects data:/file: opaque null origins & plaintext http://
    const merchantAuth = parseMerchantCrawlerAuth({
      signature: 'sig1=:dGVzdHNpZw==:',
      signature_input: 'sig1=("@authority");created=1766700000',
    })
    const fallback = { 'X-Fallback': 'bot' }
    expect(
      resolveOriginScopedCrawlerHeaders({
        targetUrl: 'data:text/plain,hello',
        allowedOrigin: 'data:text/plain,world',
        merchantAuth,
        fallbackBotHeaders: fallback,
      }),
    ).toEqual(fallback)
    expect(
      resolveOriginScopedCrawlerHeaders({
        targetUrl: 'file:///etc/passwd',
        allowedOrigin: 'file:///tmp/a',
        merchantAuth,
        fallbackBotHeaders: fallback,
      }),
    ).toEqual(fallback)
    expect(
      resolveOriginScopedCrawlerHeaders({
        targetUrl: 'http://shop.example.com/products',
        allowedOrigin: 'http://shop.example.com',
        merchantAuth,
        fallbackBotHeaders: fallback,
      }),
    ).toEqual(fallback)

    // P1-13b: normalizeHttpsUrl & resolveSignatureAgentUrl block private/loopback/metadata hosts, strip #hash, reject \ and "
    for (const ssrfUrl of [
      'https://127.0.0.1/.well-known/http-message-signatures-directory',
      'https://localhost/.well-known/http-message-signatures-directory',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/dir',
      'https://10.0.0.1/dir',
    ]) {
      await expect(
        signWebBotAuthHeaders({
          url: 'https://merchant.example.com/',
          privateJwk,
          signatureAgentUrl: ssrfUrl,
        }),
      ).rejects.toThrow(/private|loopback|metadata/i)
    }
    await expect(
      signWebBotAuthHeaders({
        url: 'https://merchant.example.com/',
        privateJwk,
        botAuthority: 'localhost',
      }),
    ).rejects.toThrow(/private|loopback|metadata/i)

    const hashStripped = await signWebBotAuthHeaders({
      url: 'https://merchant.example.com/',
      privateJwk,
      signatureAgentUrl: 'https://bot.acme.test/.well-known/http-message-signatures-directory#frag',
      nowSec,
    })
    expect(hashStripped!['Signature-Agent']).toBe(
      '"https://bot.acme.test/.well-known/http-message-signatures-directory"',
    )

    await expect(
      signWebBotAuthHeaders({
        url: 'https://merchant.example.com/',
        privateJwk,
        signatureAgentUrl: 'https://bot.acme.test/dir?x=\\bad',
      }),
    ).rejects.toThrow(/RFC 8941|disallowed/i)
    await expect(
      signWebBotAuthHeaders({
        url: 'https://merchant.example.com/',
        privateJwk,
        signatureAgentUrl: 'https://bot.acme.test/dir?x="evil"',
      }),
    ).rejects.toThrow(/RFC 8941|disallowed/i)

    // P2-16a: Fractional nowSec / ttlSec are floored to RFC 8941 integers
    const flooredHeaders = await signWebBotAuthHeaders({
      url: 'https://merchant.example.com/',
      privateJwk,
      botAuthority: 'scanner.acme.test',
      nowSec: 1766700000.9,
      ttlSec: 300.7,
    })
    expect(flooredHeaders!['Signature-Input']).toContain(';created=1766700000;expires=1766700300;')

    // P2-16b: Anchored RFC9421_SIG_INPUT_RE & Signature/Signature-Input label parity
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'sig1=:dGVzdA==:',
        signature_input: 'sig1=("@authority");created=1 trailing garbage',
      }),
    ).toThrow(/Signature-Input/i)
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'sig1=:dGVzdA==:',
        signature_input: 'sig2=("@authority");created=1',
      }),
    ).toThrow(/labels must match/i)
    const multiLabel = parseMerchantCrawlerAuth({
      signature: 'sig1=:dGVzdA==:, sig2=:YWJjZA==:',
      signature_input: 'sig1=("@authority");created=1, sig2=("@authority" "signature-agent");created=1',
    })
    expect(multiLabel?.signature).toBe('sig1=:dGVzdA==:, sig2=:YWJjZA==:')
  })

  it('Round-2 regressions: resists exponential ReDoS in Signature-Input and rejects empty/duplicate keyid or alg params', async () => {
    // 1. Exponential ReDoS resistance on untrusted Signature-Input (n=25 must finish in linear time)
    const redosInput = `sig1=(${Array.from({ length: 25 }, () => '"a"').join('  ')} !)`
    const start = Date.now()
    expect(() =>
      parseMerchantCrawlerAuth({
        signature: 'sig1=:dGVzdA==:',
        signature_input: redosInput,
      }),
    ).toThrow(/Signature-Input/i)
    expect(Date.now() - start).toBeLessThan(100)

    // 2. Empty keyid="", duplicate keyid, and duplicate alg must fail closed
    const privateJwk = await generateTestEd25519Jwk()
    const otherJwk = await generateTestEd25519Jwk()
    const dir = await buildPublicKeyDirectory([privateJwk, otherJwk])
    expect(dir).not.toBeNull()
    const nowSec = Math.floor(Date.now() / 1000)

    const signed = await signWebBotAuthHeaders({
      url: 'https://merchant.example.com/products/test',
      privateJwk,
      botAuthority: 'bot.acme.test',
      nowSec,
      ttlSec: 300,
    })
    expect(signed).not.toBeNull()

    // Baseline valid signature must verify true
    expect(
      await verifyWebBotAuthHeaders({
        url: 'https://merchant.example.com/products/test',
        headers: signed!,
        publicJwk: dir!,
        nowSec,
      }),
    ).toBe(true)

    const emptyKeyIdInput = signed!['Signature-Input'].replace(/;keyid="[^"]+"/, ';keyid=""')
    const dupKeyIdInput = `${signed!['Signature-Input']};keyid="second-kid"`
    const dupAlgInput = signed!['Signature-Input'].replace(
      ';alg="ed25519"',
      ';alg="none";alg="ed25519"',
    )

    for (const badInput of [emptyKeyIdInput, dupKeyIdInput, dupAlgInput]) {
      const ok = await verifyWebBotAuthHeaders({
        url: 'https://merchant.example.com/products/test',
        headers: { ...signed!, 'Signature-Input': badInput },
        publicJwk: dir!,
        nowSec,
      })
      expect(ok).toBe(false)
    }
  })
})
