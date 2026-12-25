/**
 * Workerd-safe fetch resolver.
 *
 * In Cloudflare Workers (`workerd`), detaching `globalThis.fetch` into a bare variable
 * and invoking it (`const fn = globalThis.fetch; fn(url)`) throws
 * `TypeError: Illegal invocation` because `fetch` requires `globalThis` as its `this` receiver.
 * Wrapping `globalThis.fetch` in an arrow function preserves `globalThis` as the receiver.
 */
export function resolveFetchImpl(raw?: typeof fetch): typeof fetch {
  if (typeof raw === 'function' && raw !== globalThis.fetch) {
    return raw
  }
  return (input, init) => globalThis.fetch(input, init)
}
