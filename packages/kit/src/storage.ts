import { AisaasError } from '@aisaaskit/core'
import { bytesToHex, hmacSha256Hex, timingSafeEqualHex } from './_crypto.js'
import { resolveFetchImpl } from './_fetch.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

function sanitizeSegment(raw: string, label: string): string {
  const cleaned = raw.trim().replaceAll('\\', '/')
  if (!cleaned || cleaned.includes('..') || cleaned.includes('/') || cleaned.includes('\0')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid ${label} "${raw}": path traversal or separator characters are forbidden`,
    )
  }
  if (!SAFE_SEGMENT.test(cleaned)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid ${label} "${raw}": must match ${SAFE_SEGMENT.source}`,
    )
  }
  return cleaned
}

function encodeOwnerPrefix(ownerKey: string): string {
  if (!ownerKey || ownerKey.trim().length === 0) {
    throw new AisaasError('FORBIDDEN', 'ownerKey is required for storage isolation')
  }
  return `owners/${encodeURIComponent(ownerKey.trim())}/`
}

/**
 * Builds an owner-isolated R2 object key (`owners/<encodedOwner>/<category>/<safeFilename>`).
 * Rejects path traversal (`..`), slashes, and null bytes.
 */
export function buildOwnerStorageKey(ownerKey: string, category: string, filename: string): string {
  const prefix = encodeOwnerPrefix(ownerKey)
  const safeCat = sanitizeSegment(category, 'category')
  const safeFile = sanitizeSegment(filename, 'filename')
  return `${prefix}${safeCat}/${safeFile}`
}

/**
 * Verifies a storage key strictly belongs to `ownerKey`; throws `FORBIDDEN` on cross-owner access.
 */
export function assertOwnerStorageKey(storageKey: string, ownerKey: string): void {
  const prefix = encodeOwnerPrefix(ownerKey)
  if (!storageKey.startsWith(prefix) || storageKey.includes('..')) {
    throw new AisaasError('FORBIDDEN', `Storage key "${storageKey}" does not belong to owner "${ownerKey}"`)
  }
}

export async function signStorageReadToken(params: {
  storageKey: string
  ownerKey: string
  secret: string
  expiresInSec?: number
  nowSec?: number
}): Promise<string> {
  assertOwnerStorageKey(params.storageKey, params.ownerKey)
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  const exp = nowSec + (params.expiresInSec ?? 300)
  const payload = `${params.storageKey}|${params.ownerKey}|${exp}`
  const sig = await hmacSha256Hex(params.secret, payload)
  return `${exp}.${sig}`
}

export async function verifyStorageReadToken(params: {
  storageKey: string
  ownerKey: string
  token: string
  secret: string
  nowSec?: number
}): Promise<{ valid: boolean; reason?: string }> {
  const prefix = encodeOwnerPrefix(params.ownerKey)
  if (!params.storageKey.startsWith(prefix)) {
    return { valid: false, reason: 'owner_mismatch' }
  }
  const parts = params.token.split('.')
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^[0-9a-f]{64}$/.test(parts[1])) {
    return { valid: false, reason: 'malformed_token' }
  }
  const exp = Number.parseInt(parts[0], 10)
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000)
  if (nowSec > exp) {
    return { valid: false, reason: 'expired' }
  }
  const expected = await hmacSha256Hex(
    params.secret,
    `${params.storageKey}|${params.ownerKey}|${exp}`,
  )
  if (!timingSafeEqualHex(parts[1], expected)) {
    return { valid: false, reason: 'invalid_signature' }
  }
  return { valid: true }
}

// ============================================================================
// Cloudflare-First Object Storage (Native R2 Binding + Portable S3-Compatible)
// ============================================================================

export interface R2HttpMetadataLike {
  contentType?: string
  contentLanguage?: string
  contentDisposition?: string
  contentEncoding?: string
  cacheControl?: string
  cacheExpiry?: Date
}

export interface R2ObjectLike {
  readonly key: string
  readonly version?: string
  readonly size: number
  readonly etag?: string
  readonly httpEtag?: string
  readonly uploaded?: Date | string
  readonly httpMetadata?: R2HttpMetadataLike
  readonly customMetadata?: Record<string, string>
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body?: unknown
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  json?<T = unknown>(): Promise<T>
}

export interface R2PutOptionsLike {
  httpMetadata?: R2HttpMetadataLike
  customMetadata?: Record<string, string>
}

export interface R2ListOptionsLike {
  limit?: number
  prefix?: string
  cursor?: string
  delimiter?: string
}

export interface R2ListResultLike {
  readonly objects: readonly R2ObjectLike[]
  readonly truncated: boolean
  readonly cursor?: string
  readonly delimitedPrefixes?: readonly string[]
}

/**
 * Minimal structural Duck-Type matching Cloudflare Workers `R2Bucket` binding directly.
 */
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>
  get(key: string, options?: any): Promise<R2ObjectBodyLike | R2ObjectLike | null>
  put(key: string, value: any, options?: R2PutOptionsLike): Promise<R2ObjectLike | null>
  delete(keys: string | string[]): Promise<void>
  list(options?: R2ListOptionsLike): Promise<R2ListResultLike>
}

export type ObjectStorageBodyInput = Uint8Array | ArrayBuffer | string

export interface ObjectStorageObject {
  key: string
  size: number
  etag?: string
  contentType?: string
  cacheControl?: string
  customMetadata?: Record<string, string>
  lastModified?: Date
  publicUrl?: string
}

export interface ObjectStorageGetResult extends ObjectStorageObject {
  body: Uint8Array
  text(): string
  json<T = unknown>(): T
}

export interface ObjectStoragePutOptions {
  contentType?: string
  cacheControl?: string
  customMetadata?: Record<string, string>
}

export interface ObjectStorageListOptions {
  prefix?: string
  limit?: number
  cursor?: string
}

export interface ObjectStorageListResult {
  objects: ObjectStorageObject[]
  truncated: boolean
  cursor?: string
}

export interface ObjectStorageAdapter {
  readonly provider: 'cloudflare-r2' | 's3-compatible'
  put(
    key: string,
    value: ObjectStorageBodyInput,
    opts?: ObjectStoragePutOptions,
  ): Promise<ObjectStorageObject>
  get(key: string): Promise<ObjectStorageGetResult | null>
  head(key: string): Promise<ObjectStorageObject | null>
  delete(key: string): Promise<void>
  list(opts?: ObjectStorageListOptions): Promise<ObjectStorageListResult>
  putOwned(
    ownerKey: string,
    category: string,
    filename: string,
    value: ObjectStorageBodyInput,
    opts?: ObjectStoragePutOptions,
  ): Promise<ObjectStorageObject>
  getOwned(ownerKey: string, storageKey: string): Promise<ObjectStorageGetResult | null>
  deleteOwned(ownerKey: string, storageKey: string): Promise<void>
}

function toUint8Array(value: ObjectStorageBodyInput): Uint8Array {
  if (typeof value === 'string') return encoder.encode(value)
  if (value instanceof Uint8Array) return value
  return new Uint8Array(value)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new AisaasError('VALIDATION_ERROR', 'baseUrl must be a non-empty URL string')
  }
  try {
    new URL(trimmed)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid URL "${raw}"`)
  }
  return trimmed
}

function encodePathSegmentPreservingPercent(segment: string): string {
  const parts = segment.split(/(%[0-9A-Fa-f]{2})/g)
  let out = ''
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    out += i % 2 === 1 ? part : encodeURIComponent(part)
  }
  return out
}

function encodeObjectPath(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodePathSegmentPreservingPercent(segment))
    .join('/')
}

function buildPublicUrl(baseUrl: string | undefined, key: string): string | undefined {
  if (!baseUrl) return undefined
  return `${baseUrl}/${encodeObjectPath(key)}`
}

function attachBodyHelpers(
  meta: ObjectStorageObject,
  body: Uint8Array,
): ObjectStorageGetResult {
  return {
    ...meta,
    body,
    text(): string {
      return decoder.decode(body)
    },
    json<T = unknown>(): T {
      return JSON.parse(decoder.decode(body)) as T
    },
  }
}

function withOwnedStorageHelpers(
  core: Omit<ObjectStorageAdapter, 'putOwned' | 'getOwned' | 'deleteOwned'>,
): ObjectStorageAdapter {
  return {
    ...core,
    async putOwned(
      ownerKey: string,
      category: string,
      filename: string,
      value: ObjectStorageBodyInput,
      opts?: ObjectStoragePutOptions,
    ): Promise<ObjectStorageObject> {
      const storageKey = buildOwnerStorageKey(ownerKey, category, filename)
      return core.put(storageKey, value, opts)
    },
    async getOwned(ownerKey: string, storageKey: string): Promise<ObjectStorageGetResult | null> {
      assertOwnerStorageKey(storageKey, ownerKey)
      return core.get(storageKey)
    },
    async deleteOwned(ownerKey: string, storageKey: string): Promise<void> {
      assertOwnerStorageKey(storageKey, ownerKey)
      return core.delete(storageKey)
    },
  }
}

function mapR2Object(obj: R2ObjectLike, publicBaseUrl?: string): ObjectStorageObject {
  const uploaded =
    obj.uploaded instanceof Date
      ? obj.uploaded
      : typeof obj.uploaded === 'string'
        ? new Date(obj.uploaded)
        : undefined
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    contentType: obj.httpMetadata?.contentType,
    cacheControl: obj.httpMetadata?.cacheControl,
    customMetadata: obj.customMetadata ? { ...obj.customMetadata } : undefined,
    lastModified: uploaded,
    publicUrl: buildPublicUrl(publicBaseUrl, obj.key),
  }
}

/**
 * First-class Cloudflare R2 adapter wrapping native Workers `env.STORAGE` / `env.R2` bindings directly
 * with zero runtime overhead and automatic owner-isolated `putOwned` / `getOwned` / `deleteOwned` helpers.
 */
export function createCloudflareR2Storage(
  bucket: R2BucketLike,
  opts?: { publicBaseUrl?: string },
): ObjectStorageAdapter {
  const publicBaseUrl = opts?.publicBaseUrl ? normalizeBaseUrl(opts.publicBaseUrl) : undefined

  return withOwnedStorageHelpers({
    provider: 'cloudflare-r2',
    async put(
      key: string,
      value: ObjectStorageBodyInput,
      putOpts?: ObjectStoragePutOptions,
    ): Promise<ObjectStorageObject> {
      const bytes = toUint8Array(value)
      const r2Opts: R2PutOptionsLike = {}
      if (putOpts?.contentType !== undefined || putOpts?.cacheControl !== undefined) {
        r2Opts.httpMetadata = {
          ...(putOpts.contentType !== undefined ? { contentType: putOpts.contentType } : {}),
          ...(putOpts.cacheControl !== undefined ? { cacheControl: putOpts.cacheControl } : {}),
        }
      }
      if (putOpts?.customMetadata !== undefined) {
        r2Opts.customMetadata = { ...putOpts.customMetadata }
      }

      const res = await bucket.put(
        key,
        bytes,
        r2Opts.httpMetadata || r2Opts.customMetadata ? r2Opts : undefined,
      )

      if (res) {
        return mapR2Object(res, publicBaseUrl)
      }
      return {
        key,
        size: bytes.byteLength,
        contentType: putOpts?.contentType,
        cacheControl: putOpts?.cacheControl,
        customMetadata: putOpts?.customMetadata ? { ...putOpts.customMetadata } : undefined,
        publicUrl: buildPublicUrl(publicBaseUrl, key),
      }
    },

    async get(key: string): Promise<ObjectStorageGetResult | null> {
      const obj = await bucket.get(key)
      if (!obj) return null
      if (!('arrayBuffer' in obj) || typeof obj.arrayBuffer !== 'function') {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `R2 GET "${key}" returned object metadata without a readable body`,
        )
      }
      const buf = await obj.arrayBuffer()
      const body = new Uint8Array(buf)
      return attachBodyHelpers(mapR2Object(obj, publicBaseUrl), body)
    },

    async head(key: string): Promise<ObjectStorageObject | null> {
      const obj = await bucket.head(key)
      return obj ? mapR2Object(obj, publicBaseUrl) : null
    },

    async delete(key: string): Promise<void> {
      await bucket.delete(key)
    },

    async list(listOpts?: ObjectStorageListOptions): Promise<ObjectStorageListResult> {
      const res = await bucket.list({
        prefix: listOpts?.prefix,
        limit: listOpts?.limit,
        cursor: listOpts?.cursor,
      })
      return {
        objects: res.objects.map((o) => mapR2Object(o, publicBaseUrl)),
        truncated: Boolean(res.truncated),
        cursor: res.cursor,
      }
    },
  })
}

// ============================================================================
// Portable S3-Compatible Storage Adapter (Zero AWS SDK — Pure Web Crypto SigV4)
// ============================================================================

export interface S3CompatibleStorageConfig {
  endpoint: string
  bucket: string
  region?: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle?: boolean
  publicBaseUrl?: string
  fetchImpl?: typeof fetch
  now?: () => Date
}

function awsUriEncode(input: string, encodeSlash = true): string {
  const bytes = encoder.encode(input)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    const ch = String.fromCharCode(b)
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      ch === '_' ||
      ch === '-' ||
      ch === '~' ||
      ch === '.'
    ) {
      out += ch
    } else if (ch === '/' && !encodeSlash) {
      out += '/'
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return out
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes))
  return bytesToHex(new Uint8Array(digest))
}

async function hmacSha256Raw(key: Uint8Array, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(encoder.encode(message)))
  return new Uint8Array(sig)
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  const year = date.getUTCFullYear()
  const month = pad2(date.getUTCMonth() + 1)
  const day = pad2(date.getUTCDate())
  const hours = pad2(date.getUTCHours())
  const minutes = pad2(date.getUTCMinutes())
  const seconds = pad2(date.getUTCSeconds())
  const dateStamp = `${year}${month}${day}`
  return {
    dateStamp,
    amzDate: `${dateStamp}T${hours}${minutes}${seconds}Z`,
  }
}

function stripEtagQuotes(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  return raw.replace(/^W\//, '').replace(/^"|"$/g, '')
}

function extractCustomMetadata(headers: Headers): Record<string, string> | undefined {
  const custom: Record<string, string> = {}
  let found = false
  headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (lower.startsWith('x-amz-meta-')) {
      custom[lower.slice('x-amz-meta-'.length)] = value
      found = true
    }
  })
  return found ? custom : undefined
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function readXmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  return match ? unescapeXml(match[1]) : undefined
}

function parseS3ListObjectsXml(xml: string, publicBaseUrl?: string): ObjectStorageListResult {
  const objects: ObjectStorageObject[] = []
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g
  let match: RegExpExecArray | null
  while ((match = contentsRegex.exec(xml)) !== null) {
    const block = match[1]
    const key = readXmlTag(block, 'Key')
    if (!key) continue
    const sizeRaw = readXmlTag(block, 'Size')
    const etagRaw = readXmlTag(block, 'ETag')
    const lastModifiedRaw = readXmlTag(block, 'LastModified')
    objects.push({
      key,
      size: sizeRaw ? Number.parseInt(sizeRaw, 10) : 0,
      etag: stripEtagQuotes(etagRaw),
      lastModified: lastModifiedRaw ? new Date(lastModifiedRaw) : undefined,
      publicUrl: buildPublicUrl(publicBaseUrl, key),
    })
  }
  const truncated = readXmlTag(xml, 'IsTruncated')?.toLowerCase() === 'true'
  const cursor = readXmlTag(xml, 'NextContinuationToken')
  return { objects, truncated, cursor }
}

/**
 * Portable S3-compatible object storage adapter using pure Web Crypto AWS SigV4 (zero AWS SDK).
 * Works across Cloudflare Workers (R2 S3 API) and Node.js (AWS S3, Aliyun OSS, MinIO).
 */
export function createS3CompatibleStorage(config: S3CompatibleStorageConfig): ObjectStorageAdapter {
  const normalizedEndpoint = normalizeBaseUrl(config.endpoint)
  const bucket = config.bucket.trim()
  if (!bucket) {
    throw new AisaasError('VALIDATION_ERROR', 'S3 bucket name is required')
  }
  if (!config.accessKeyId.trim() || !config.secretAccessKey.trim()) {
    throw new AisaasError('VALIDATION_ERROR', 'S3 accessKeyId and secretAccessKey are required')
  }

  const endpointUrl = new URL(normalizedEndpoint)
  const endpointBasePath = endpointUrl.pathname.replace(/\/+$/, '')
  const region = config.region?.trim() || 'auto'
  const forcePathStyle = config.forcePathStyle ?? true
  const publicBaseUrl = config.publicBaseUrl ? normalizeBaseUrl(config.publicBaseUrl) : undefined
  const fetchFn = resolveFetchImpl(config.fetchImpl)
  const nowFn = config.now ?? (() => new Date())

  const buildRequestUrl = (
    key?: string,
    query?: Record<string, string | undefined>,
  ): { url: URL; canonicalUri: string; canonicalQuery: string } => {
    const target = new URL(endpointUrl.origin)
    if (!forcePathStyle) {
      target.hostname = `${bucket}.${target.hostname}`
    }

    const cleanKey = key ? key.replace(/^\/+/, '') : ''
    let canonicalUri: string
    if (forcePathStyle) {
      const bucketSeg = `/${awsUriEncode(bucket)}`
      canonicalUri = cleanKey
        ? `${endpointBasePath}${bucketSeg}/${awsUriEncode(cleanKey, false)}`
        : `${endpointBasePath}${bucketSeg}`
    } else {
      canonicalUri = cleanKey
        ? `${endpointBasePath}/${awsUriEncode(cleanKey, false)}`
        : `${endpointBasePath}/`
    }
    if (!canonicalUri.startsWith('/')) {
      canonicalUri = `/${canonicalUri}`
    }

    const queryPairs: Array<[string, string]> = []
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          queryPairs.push([awsUriEncode(k), awsUriEncode(v)])
        }
      }
    }
    queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')

    target.pathname = canonicalUri
    target.search = canonicalQuery ? `?${canonicalQuery}` : ''
    return { url: target, canonicalUri, canonicalQuery }
  }

  const signedFetch = async (params: {
    method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'
    key?: string
    query?: Record<string, string | undefined>
    body?: Uint8Array
    extraHeaders?: Record<string, string>
  }): Promise<Response> => {
    const { url, canonicalUri, canonicalQuery } = buildRequestUrl(params.key, params.query)
    const bodyBytes = params.body ?? new Uint8Array(0)
    const payloadHash = await sha256HexBytes(bodyBytes)
    const { amzDate, dateStamp } = formatAmzDate(nowFn())

    const headersToSign: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    }
    if (params.extraHeaders) {
      for (const [k, v] of Object.entries(params.extraHeaders)) {
        headersToSign[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ')
      }
    }

    const sortedKeys = Object.keys(headersToSign).sort()
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]}\n`).join('')
    const signedHeaders = sortedKeys.join(';')

    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n')

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
    const canonicalRequestHash = await sha256HexBytes(encoder.encode(canonicalRequest))
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      canonicalRequestHash,
    ].join('\n')

    const kDate = await hmacSha256Raw(encoder.encode(`AWS4${config.secretAccessKey}`), dateStamp)
    const kRegion = await hmacSha256Raw(kDate, region)
    const kService = await hmacSha256Raw(kRegion, 's3')
    const kSigning = await hmacSha256Raw(kService, 'aws4_request')
    const signature = bytesToHex(await hmacSha256Raw(kSigning, stringToSign))

    const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

    // Keep `host` in the SigV4 canonical signed headers above, but omit it from
    // Fetch RequestInit headers because Workers/Undici forbid manual `host` headers.
    const requestHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(headersToSign)) {
      if (k !== 'host') {
        requestHeaders[k] = v
      }
    }
    requestHeaders.authorization = authorization

    const init: RequestInit = {
      method: params.method,
      headers: requestHeaders,
    }
    if (params.method === 'PUT') {
      init.body = toArrayBuffer(bodyBytes)
    }

    return fetchFn(url.toString(), init)
  }

  return withOwnedStorageHelpers({
    provider: 's3-compatible',
    async put(
      key: string,
      value: ObjectStorageBodyInput,
      putOpts?: ObjectStoragePutOptions,
    ): Promise<ObjectStorageObject> {
      const bytes = toUint8Array(value)
      const extraHeaders: Record<string, string> = {}
      if (putOpts?.contentType) extraHeaders['content-type'] = putOpts.contentType
      if (putOpts?.cacheControl) extraHeaders['cache-control'] = putOpts.cacheControl
      if (putOpts?.customMetadata) {
        for (const [k, v] of Object.entries(putOpts.customMetadata)) {
          extraHeaders[`x-amz-meta-${k.toLowerCase()}`] = v
        }
      }

      const res = await signedFetch({
        method: 'PUT',
        key,
        body: bytes,
        extraHeaders,
      })
      if (!res.ok) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `S3 PUT "${key}" failed with status ${res.status}`,
          { status: res.status },
        )
      }

      return {
        key,
        size: bytes.byteLength,
        etag: stripEtagQuotes(res.headers.get('etag')),
        contentType: putOpts?.contentType,
        cacheControl: putOpts?.cacheControl,
        customMetadata: putOpts?.customMetadata ? { ...putOpts.customMetadata } : undefined,
        publicUrl: buildPublicUrl(publicBaseUrl, key),
      }
    },

    async get(key: string): Promise<ObjectStorageGetResult | null> {
      const res = await signedFetch({ method: 'GET', key })
      if (res.status === 404) return null
      if (!res.ok) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `S3 GET "${key}" failed with status ${res.status}`,
          { status: res.status },
        )
      }
      const body = new Uint8Array(await res.arrayBuffer())
      const lastModifiedRaw = res.headers.get('last-modified')
      const meta: ObjectStorageObject = {
        key,
        size: body.byteLength,
        etag: stripEtagQuotes(res.headers.get('etag')),
        contentType: res.headers.get('content-type') ?? undefined,
        cacheControl: res.headers.get('cache-control') ?? undefined,
        customMetadata: extractCustomMetadata(res.headers),
        lastModified: lastModifiedRaw ? new Date(lastModifiedRaw) : undefined,
        publicUrl: buildPublicUrl(publicBaseUrl, key),
      }
      return attachBodyHelpers(meta, body)
    },

    async head(key: string): Promise<ObjectStorageObject | null> {
      const res = await signedFetch({ method: 'HEAD', key })
      if (res.status === 404) return null
      if (!res.ok) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `S3 HEAD "${key}" failed with status ${res.status}`,
          { status: res.status },
        )
      }
      const contentLen = res.headers.get('content-length')
      const lastModifiedRaw = res.headers.get('last-modified')
      return {
        key,
        size: contentLen ? Number.parseInt(contentLen, 10) : 0,
        etag: stripEtagQuotes(res.headers.get('etag')),
        contentType: res.headers.get('content-type') ?? undefined,
        cacheControl: res.headers.get('cache-control') ?? undefined,
        customMetadata: extractCustomMetadata(res.headers),
        lastModified: lastModifiedRaw ? new Date(lastModifiedRaw) : undefined,
        publicUrl: buildPublicUrl(publicBaseUrl, key),
      }
    },

    async delete(key: string): Promise<void> {
      const res = await signedFetch({ method: 'DELETE', key })
      if (res.status === 404) return
      if (!res.ok) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `S3 DELETE "${key}" failed with status ${res.status}`,
          { status: res.status },
        )
      }
    },

    async list(listOpts?: ObjectStorageListOptions): Promise<ObjectStorageListResult> {
      const res = await signedFetch({
        method: 'GET',
        query: {
          'list-type': '2',
          prefix: listOpts?.prefix,
          'max-keys': listOpts?.limit !== undefined ? String(listOpts.limit) : undefined,
          'continuation-token': listOpts?.cursor,
        },
      })
      if (!res.ok) {
        throw new AisaasError('INTERNAL_ERROR', `S3 LIST failed with status ${res.status}`, {
          status: res.status,
        })
      }
      const xml = await res.text()
      return parseS3ListObjectsXml(xml, publicBaseUrl)
    },
  })
}

// ============================================================================
// Cloudflare-First CDN Helper (Cache-Control, /cdn-cgi/image, Signed URL, Purge)
// ============================================================================

export type CachePreset = 'immutable' | 'public_swr' | 'public_short' | 'private_no_store'

export interface CacheControlOverrides {
  maxAge?: number
  sMaxAge?: number
  swr?: number
}

export function buildCacheControlHeader(
  preset: CachePreset,
  overrides?: CacheControlOverrides,
): string {
  switch (preset) {
    case 'immutable': {
      const maxAge = Math.max(0, Math.floor(overrides?.maxAge ?? 31_536_000))
      const parts = ['public', `max-age=${maxAge}`]
      if (overrides?.sMaxAge !== undefined) {
        parts.push(`s-maxage=${Math.max(0, Math.floor(overrides.sMaxAge))}`)
      }
      parts.push('immutable')
      return parts.join(', ')
    }
    case 'public_swr': {
      const maxAge = Math.max(0, Math.floor(overrides?.maxAge ?? 300))
      const sMaxAge = Math.max(0, Math.floor(overrides?.sMaxAge ?? 3600))
      const swr = Math.max(0, Math.floor(overrides?.swr ?? 86_400))
      return `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`
    }
    case 'public_short': {
      const maxAge = Math.max(0, Math.floor(overrides?.maxAge ?? 60))
      const sMaxAge = Math.max(0, Math.floor(overrides?.sMaxAge ?? 300))
      const parts = ['public', `max-age=${maxAge}`, `s-maxage=${sMaxAge}`]
      if (overrides?.swr !== undefined) {
        parts.push(`stale-while-revalidate=${Math.max(0, Math.floor(overrides.swr))}`)
      }
      return parts.join(', ')
    }
    case 'private_no_store':
      return 'private, no-store, no-cache, must-revalidate'
  }
}

function buildCdnCacheControlHeader(
  preset: CachePreset,
  overrides?: CacheControlOverrides,
): string {
  switch (preset) {
    case 'immutable': {
      const ttl = Math.max(0, Math.floor(overrides?.sMaxAge ?? overrides?.maxAge ?? 31_536_000))
      return `public, max-age=${ttl}, immutable`
    }
    case 'public_swr': {
      const ttl = Math.max(0, Math.floor(overrides?.sMaxAge ?? 3600))
      const swr = Math.max(0, Math.floor(overrides?.swr ?? 86_400))
      return `public, max-age=${ttl}, stale-while-revalidate=${swr}`
    }
    case 'public_short': {
      const ttl = Math.max(0, Math.floor(overrides?.sMaxAge ?? 300))
      if (overrides?.swr !== undefined) {
        return `public, max-age=${ttl}, stale-while-revalidate=${Math.max(0, Math.floor(overrides.swr))}`
      }
      return `public, max-age=${ttl}`
    }
    case 'private_no_store':
      return 'no-store'
  }
}

export interface CloudflareCdnConfig {
  baseUrl: string
  zoneId?: string
  apiToken?: string
  fetchImpl?: typeof fetch
}

export interface CloudflareCdnAssetUrlOptions {
  version?: string
  width?: number
  format?: 'auto' | 'webp' | 'avif'
  quality?: number
}

export interface CloudflareCdnPurgeResult {
  ok: boolean
  status: number
  purgedCount: number
  resultId?: string
}

export interface CloudflareCdnClient {
  assetUrl(key: string, opts?: CloudflareCdnAssetUrlOptions): string
  /**
   * Builds a signed read URL whose pathname preserves existing percent-encoding in `storageKey`
   * (such as `owners/user%3Aalice/...` from `buildOwnerStorageKey`), so a Worker stripping
   * `pathPrefix` from `new URL(req.url).pathname` can pass the key directly to `verifyStorageReadToken`.
   */
  signedReadUrl(params: {
    storageKey: string
    ownerKey: string
    secret: string
    pathPrefix?: string
    expiresInSec?: number
    nowSec?: number
  }): Promise<string>
  cacheHeaders(
    preset: CachePreset,
    overrides?: CacheControlOverrides,
  ): { 'Cache-Control': string; 'CDN-Cache-Control': string }
  purgeUrls(urls: readonly string[]): Promise<CloudflareCdnPurgeResult>
  purgeTags(tags: readonly string[]): Promise<CloudflareCdnPurgeResult>
}

const CLOUDFLARE_PURGE_BATCH_LIMIT = 30

/**
 * Creates a Cloudflare-first CDN helper for asset URLs (including `/cdn-cgi/image/...` transforms),
 * signed Worker/R2 read URLs, `Cache-Control` + `CDN-Cache-Control` headers, and Zone Cache Purge API calls.
 */
export function createCloudflareCdnClient(config: CloudflareCdnConfig): CloudflareCdnClient {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const fetchFn = resolveFetchImpl(config.fetchImpl)

  const requirePurgeCredentials = (): { zoneId: string; apiToken: string } => {
    const zoneId = config.zoneId?.trim()
    const apiToken = config.apiToken?.trim()
    if (!zoneId || !apiToken) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Cloudflare CDN cache purge requires both zoneId and apiToken',
      )
    }
    return { zoneId, apiToken }
  }

  const callPurgeApi = async (
    payload: { files: string[] } | { tags: string[] },
    count: number,
  ): Promise<CloudflareCdnPurgeResult> => {
    const { zoneId, apiToken } = requirePurgeCredentials()
    const endpoint = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    let parsed: { success?: boolean; errors?: unknown[]; result?: { id?: string } } | null = null
    try {
      parsed = (await res.json()) as {
        success?: boolean
        errors?: unknown[]
        result?: { id?: string }
      }
    } catch {
      parsed = null
    }

    if (!res.ok || parsed?.success === false) {
      throw new AisaasError(
        'INTERNAL_ERROR',
        `Cloudflare cache purge failed with status ${res.status}`,
        {
          status: res.status,
          details: parsed?.errors ? { errors: parsed.errors } : undefined,
        },
      )
    }

    return {
      ok: true,
      status: res.status,
      purgedCount: count,
      resultId: parsed?.result?.id,
    }
  }

  const callPurgeBatches = async (
    kind: 'files' | 'tags',
    items: readonly string[],
  ): Promise<CloudflareCdnPurgeResult> => {
    let totalPurged = 0
    let lastStatus = 200
    let lastResultId: string | undefined

    for (let i = 0; i < items.length; i += CLOUDFLARE_PURGE_BATCH_LIMIT) {
      const batch = items.slice(i, i + CLOUDFLARE_PURGE_BATCH_LIMIT)
      const payload = kind === 'files' ? { files: batch } : { tags: batch }
      const res = await callPurgeApi(payload, batch.length)
      totalPurged += res.purgedCount
      lastStatus = res.status
      if (res.resultId !== undefined) {
        lastResultId = res.resultId
      }
    }

    return {
      ok: true,
      status: lastStatus,
      purgedCount: totalPurged,
      resultId: lastResultId,
    }
  }

  return {
    assetUrl(key: string, opts?: CloudflareCdnAssetUrlOptions): string {
      const encodedKey = encodeObjectPath(key)
      const directives: string[] = []
      if (opts?.width !== undefined) {
        if (!Number.isFinite(opts.width) || opts.width <= 0) {
          throw new AisaasError('VALIDATION_ERROR', 'CDN image width must be a positive number')
        }
        directives.push(`width=${Math.round(opts.width)}`)
      }
      if (opts?.format !== undefined) {
        directives.push(`format=${opts.format}`)
      }
      if (opts?.quality !== undefined) {
        if (!Number.isFinite(opts.quality) || opts.quality < 1 || opts.quality > 100) {
          throw new AisaasError('VALIDATION_ERROR', 'CDN image quality must be between 1 and 100')
        }
        directives.push(`quality=${Math.round(opts.quality)}`)
      }

      const path =
        directives.length > 0
          ? `${baseUrl}/cdn-cgi/image/${directives.join(',')}/${encodedKey}`
          : `${baseUrl}/${encodedKey}`

      if (opts?.version) {
        return `${path}?v=${encodeURIComponent(opts.version)}`
      }
      return path
    },

    async signedReadUrl(params: {
      storageKey: string
      ownerKey: string
      secret: string
      pathPrefix?: string
      expiresInSec?: number
      nowSec?: number
    }): Promise<string> {
      const token = await signStorageReadToken({
        storageKey: params.storageKey,
        ownerKey: params.ownerKey,
        secret: params.secret,
        expiresInSec: params.expiresInSec,
        nowSec: params.nowSec,
      })

      const rawPrefix = params.pathPrefix ?? '/files'
      const normalizedPrefix = rawPrefix.trim().replace(/^\/+|\/+$/g, '')
      const prefixPart = normalizedPrefix ? `/${normalizedPrefix}` : ''
      const encodedKey = encodeObjectPath(params.storageKey)
      return `${baseUrl}${prefixPart}/${encodedKey}?token=${encodeURIComponent(token)}`
    },

    cacheHeaders(
      preset: CachePreset,
      overrides?: CacheControlOverrides,
    ): { 'Cache-Control': string; 'CDN-Cache-Control': string } {
      return {
        'Cache-Control': buildCacheControlHeader(preset, overrides),
        'CDN-Cache-Control': buildCdnCacheControlHeader(preset, overrides),
      }
    },

    async purgeUrls(urls: readonly string[]): Promise<CloudflareCdnPurgeResult> {
      if (urls.length === 0) {
        throw new AisaasError('VALIDATION_ERROR', 'purgeUrls requires at least one URL')
      }
      const files = urls.map((raw) => {
        const trimmed = raw.trim()
        if (/^https?:\/\//i.test(trimmed)) return trimmed
        return `${baseUrl}/${trimmed.replace(/^\/+/, '')}`
      })
      return callPurgeBatches('files', files)
    },

    async purgeTags(tags: readonly string[]): Promise<CloudflareCdnPurgeResult> {
      const cleaned = tags.map((t) => t.trim()).filter(Boolean)
      if (cleaned.length === 0) {
        throw new AisaasError('VALIDATION_ERROR', 'purgeTags requires at least one cache tag')
      }
      return callPurgeBatches('tags', cleaned)
    },
  }
}
