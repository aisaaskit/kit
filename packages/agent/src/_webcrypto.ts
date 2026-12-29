// Pure Web Standards fetch receiver guard, SHA-256 & constant-time compare (Cloudflare Workers + Node 20+)

const encoder = new TextEncoder()

export function resolveFetchImpl(raw?: typeof fetch): typeof fetch {
  if (typeof raw === 'function' && raw !== globalThis.fetch) {
    return raw
  }
  return (input, init) => globalThis.fetch(input, init)
}

export async function sha256HexAsync(message: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(message))
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
