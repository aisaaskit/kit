import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { EXIT_CODES, type ExitCode } from '@aisaaskit/core/contracts'
import {
  evaluatePackageBudget,
  injectXhsCompatShim,
  MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
} from './build.js'
import { isMiniGameChannel, type DistributionChannel } from './types.js'

export interface ChannelPackRules {
  channel: DistributionChannel
  stripSiteShell: boolean
  stripExternalFonts: boolean
  noOutbound: boolean
  noCrossPromo: boolean
  forbidDirectLocalStorage: boolean
  offlineZeroExternalRequests: boolean
  maxMainPackageBytes: number | null
  requireXhsShim: boolean
  allowedExternalHosts: readonly string[]
}

export const CHANNEL_PACK_RULES: Record<DistributionChannel, ChannelPackRules> = {
  playgama: {
    channel: 'playgama',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: true,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: ['playgama.com'],
  },
  crazygames: {
    channel: 'crazygames',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: ['sdk.crazygames.com'],
  },
  gd: {
    channel: 'gd',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: ['html5.api.gamedistribution.com'],
  },
  poki: {
    channel: 'poki',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: ['game-cdn.poki.com'],
  },
  itch: {
    channel: 'itch',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: false,
    noCrossPromo: false,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: [],
  },
  y8: {
    channel: 'y8',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: [],
  },
  kongregate: {
    channel: 'kongregate',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: true,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: true,
    maxMainPackageBytes: null,
    requireXhsShim: false,
    allowedExternalHosts: [],
  },
  wx: {
    channel: 'wx',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: false,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: false,
    maxMainPackageBytes: MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
    requireXhsShim: false,
    allowedExternalHosts: [],
  },
  tt: {
    channel: 'tt',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: false,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: false,
    maxMainPackageBytes: MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
    requireXhsShim: false,
    allowedExternalHosts: [],
  },
  xhs: {
    channel: 'xhs',
    stripSiteShell: true,
    stripExternalFonts: true,
    noOutbound: true,
    noCrossPromo: false,
    forbidDirectLocalStorage: false,
    offlineZeroExternalRequests: false,
    maxMainPackageBytes: MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
    requireXhsShim: true,
    allowedExternalHosts: [],
  },
}

export interface ChannelComplianceViolation {
  code:
    | 'PLAYGAMA_DIRECT_LOCALSTORAGE'
    | 'CHANNEL_OUTBOUND_LINK'
    | 'CHANNEL_CROSS_PROMO'
    | 'EXTERNAL_FONT_LEAK'
    | 'OFFLINE_EXTERNAL_REQUEST'
    | 'MINIGAME_BUDGET_EXCEEDED'
    | 'XHS_SHIM_MISSING'
  severity: 'error' | 'warning'
  file: string
  message: string
  details?: Record<string, unknown>
}

export interface ChannelComplianceReport {
  ok: boolean
  exitCode: ExitCode
  channel: DistributionChannel
  totalBytes: number
  violations: ChannelComplianceViolation[]
}

/**
 * Strips site shell blocks (<header/nav/footer data-site-shell>, site analytics/adsense)
 * and external font links (Google Fonts) when packaging standalone portal/mini-game builds.
 */
export function stripSiteShellAndExternalFonts(html: string): string {
  let out = html
  // Strip explicit site shell containers
  out = out.replace(
    /<(header|nav|footer|aside|section|div)[^>]*\bdata-site-(?:shell|nav|footer|header)\b[^>]*>[\s\S]*?<\/\1>/gi,
    '',
  )
  // Strip external Google Fonts links & preconnects
  out = out.replace(
    /<link[^>]+href=["']https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^"']*["'][^>]*>/gi,
    '',
  )
  // Strip @import url(...fonts.googleapis.com...) in inline styles
  out = out.replace(
    /@import\s+url\(["']?https?:\/\/fonts\.googleapis\.com[^)"']*["']?\)\s*;?/gi,
    '',
  )
  // Strip AdSense & GA4 site scripts
  out = out.replace(
    /<script[^>]+src=["']https?:\/\/(?:pagead2\.googlesyndication\.com|www\.googletagmanager\.com)[^"']*["'][^>]*><\/script>/gi,
    '',
  )
  return out
}

function byteLengthUtf8(content: string | Uint8Array): number {
  if (typeof content === 'string') {
    return new TextEncoder().encode(content).byteLength
  }
  return content.byteLength
}

function isTextAsset(filePath: string): boolean {
  return /\.(?:html?|m?js|cjs|ts|css|json)$/i.test(filePath)
}

const NON_REQUEST_URL_PREFIXES = [
  'http://www.w3.org/',
  'https://www.w3.org/',
  'http://w3.org/',
  'https://w3.org/',
  'https://schema.org',
  'http://schema.org',
  'https://react.dev/errors',
  'https://reactjs.org/docs/error-decoder',
  'https://fb.me/react',
] as const

const NETWORK_SINK_BEFORE_RE =
  /(?:\bfetch\s*\(|\b(?:XMLHttpRequest|WebSocket|EventSource)\b|\bsendBeacon\s*\(|\bwindow\.open\s*\(|\blocation\.(?:href|assign|replace)\b|\bimport\s*\(|\.\s*src\s*=|setAttribute\s*\(\s*['"](?:src|href)['"])[^;{}]{0,160}$/i

function isNonRequestUrl(raw: string): boolean {
  if (NON_REQUEST_URL_PREFIXES.some((prefix) => raw.startsWith(prefix))) {
    return true
  }
  try {
    const host = new URL(raw).hostname.toLowerCase()
    // RFC 2606 reserved .invalid domain (e.g. new URL(path, 'https://example.invalid'))
    if (host === 'invalid' || host.endsWith('.invalid')) {
      return true
    }
  } catch {
    // Let caller handle malformed URLs
  }
  return false
}

function isClipboardOrShareTextUrl(source: string, matchIndex: number, matchLength: number): boolean {
  const before = source.slice(Math.max(0, matchIndex - 200), matchIndex)
  const after = source.slice(matchIndex + matchLength, Math.min(source.length, matchIndex + matchLength + 120))
  if (NETWORK_SINK_BEFORE_RE.test(before)) {
    return false
  }
  if (/\bclipboard\s*\.\s*writeText\s*\([^)]*$/i.test(before)) {
    return true
  }
  if (/^\s*["'`]\s*\]\s*\.\s*join\s*\(\s*(?:["']\\n["']|`(?:\r?\n|\\n)`)\s*\)/.test(after)) {
    return true
  }
  if (/(?:\\n|\r?\n)\s*$/.test(before) && /["'`][^"'`]*$/.test(before)) {
    return true
  }
  return false
}

function preprocessForExternalUrlScan(content: string, filePath?: string): string {
  if (!filePath) return content
  if (/\.css$/i.test(filePath)) {
    return content.replace(/\/\*[\s\S]*?\*\//g, '')
  }
  if (/\.html?$/i.test(filePath)) {
    return content
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<meta\b[^>]*>/gi, '')
      .replace(/<link\b[^>]*\brel=["'](?:canonical|alternate|author|license)["'][^>]*>/gi, '')
  }
  if (/\.(?:m?js|cjs|ts)$/i.test(filePath)) {
    return content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  }
  return content
}

function extractExternalUrls(content: string, filePath?: string): string[] {
  const urls: string[] = []
  const scanned = preprocessForExternalUrlScan(content, filePath)
  const isScript = Boolean(filePath && /\.(?:m?js|cjs|ts)$/i.test(filePath))
  // Match URLs inside quotes or fetch()/src/href attributes, ignoring non-request metadata/docs/share text
  const regex = /https?:\/\/[^\s"'`)<>\\]+/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(scanned)) !== null) {
    const raw = match[0]
    if (isNonRequestUrl(raw)) {
      continue
    }
    if (isScript && isClipboardOrShareTextUrl(scanned, match.index, raw.length)) {
      continue
    }
    urls.push(raw)
  }
  return urls
}

export function validateChannelCompliance(
  files: Record<string, string | Uint8Array>,
  channel: DistributionChannel,
  options: { offlineMode?: boolean; budgetLimitBytes?: number } = {},
): ChannelComplianceReport {
  const rules = CHANNEL_PACK_RULES[channel]
  const violations: ChannelComplianceViolation[] = []
  let totalBytes = 0

  for (const [filePath, rawContent] of Object.entries(files)) {
    totalBytes += byteLengthUtf8(rawContent)
    if (!isTextAsset(filePath)) continue
    const content =
      typeof rawContent === 'string' ? rawContent : new TextDecoder().decode(rawContent)

    // 1. External fonts leak check
    if (rules.stripExternalFonts && /fonts\.(?:googleapis|gstatic)\.com/i.test(content)) {
      violations.push({
        code: 'EXTERNAL_FONT_LEAK',
        severity: 'error',
        file: filePath,
        message: `External Google Fonts reference found in "${filePath}"`,
      })
    }

    // 2. Playgama forbid direct localStorage
    if (
      rules.forbidDirectLocalStorage &&
      /\.(?:html?|m?js|cjs|ts)$/i.test(filePath) &&
      /\blocalStorage\b/.test(content)
    ) {
      violations.push({
        code: 'PLAYGAMA_DIRECT_LOCALSTORAGE',
        severity: 'error',
        file: filePath,
        message: `Direct localStorage access in "${filePath}" violates Playgama Guided Certification (use GameBridge storage)`,
      })
    }

    // 3. No outbound links (Y8 / Kongregate / Poki / Playgama / CG / GD)
    if (rules.noOutbound && /\.(?:html?|m?js|cjs|ts)$/i.test(filePath)) {
      const outboundAnchor = /<a\b[^>]*\bhref=["']https?:\/\/[^"']+["'][^>]*>/i.exec(content)
      const windowOpen = /\bwindow\.open\s*\(\s*["']https?:\/\//i.exec(content)
      if (outboundAnchor || windowOpen) {
        violations.push({
          code: 'CHANNEL_OUTBOUND_LINK',
          severity: 'error',
          file: filePath,
          message: `Outbound link or window.open detected in "${filePath}" (forbidden by ${channel} noOutbound rule)`,
        })
      }
    }

    // 4. No cross-promo (Y8 / Kongregate / Poki / Playgama)
    if (rules.noCrossPromo && /\.(?:html?|m?js|cjs|ts)$/i.test(filePath)) {
      if (
        /\bdata-cross-promo\b/i.test(content) ||
        /\bclass=["'][^"']*(?:play-next|more-games|cross-promo)[^"']*["']/i.test(content) ||
        /<a\b[^>]*\bhref=["']\/games\/[^"']+["']/i.test(content)
      ) {
        violations.push({
          code: 'CHANNEL_CROSS_PROMO',
          severity: 'error',
          file: filePath,
          message: `Cross-promotion or Play Next link detected in "${filePath}" (forbidden by ${channel} noCrossPromo rule)`,
        })
      }
    }

    // 5. Offline zero external requests
    const enforceOffline = options.offlineMode ?? rules.offlineZeroExternalRequests
    if (enforceOffline && /\.(?:html?|m?js|cjs|ts|css)$/i.test(filePath)) {
      const urls = extractExternalUrls(content, filePath)
      const disallowed = urls.filter((url) => {
        try {
          const host = new URL(url).hostname
          if (options.offlineMode === true) return true
          return !rules.allowedExternalHosts.some(
            (allowed) => host === allowed || host.endsWith(`.${allowed}`),
          )
        } catch {
          return true
        }
      })
      if (disallowed.length > 0) {
        violations.push({
          code: 'OFFLINE_EXTERNAL_REQUEST',
          severity: 'error',
          file: filePath,
          message: `External request URL(s) in "${filePath}" violate zero-external-request bundle gate: ${disallowed.slice(0, 3).join(', ')}`,
          details: { urls: disallowed },
        })
      }
    }
  }

  // 6. Mini-game 4.00 MB primary package check
  if (isMiniGameChannel(channel) || rules.maxMainPackageBytes !== null) {
    const limit = options.budgetLimitBytes ?? rules.maxMainPackageBytes ?? MINIGAME_MAIN_PACKAGE_BUDGET_BYTES
    const budget = evaluatePackageBudget(totalBytes, limit)
    if (!budget.pass) {
      violations.push({
        code: 'MINIGAME_BUDGET_EXCEEDED',
        severity: 'error',
        file: '.',
        message: `Package size ${budget.mb} MB exceeds ${budget.limitMb} MB budget for channel "${channel}"`,
        details: { bytes: budget.bytes, limitBytes: budget.limitBytes },
      })
    }
  }

  // 7. Xiaohongshu shim presence check
  if (rules.requireXhsShim) {
    const gameJs = files['game.js']
    const text =
      typeof gameJs === 'string'
        ? gameJs
        : gameJs
          ? new TextDecoder().decode(gameJs)
          : ''
    if (!text.includes('globalThis.wx = xhs')) {
      violations.push({
        code: 'XHS_SHIM_MISSING',
        severity: 'error',
        file: 'game.js',
        message: 'Xiaohongshu package is missing required wx -> xhs compatibility shim in game.js',
      })
    }
  }

  const hasErrors = violations.some((v) => v.severity === 'error')
  return {
    ok: !hasErrors,
    exitCode: hasErrors ? EXIT_CODES.GATE_FAILED : EXIT_CODES.OK,
    channel,
    totalBytes,
    violations,
  }
}

export interface PackGameInput {
  slug: string
  channel: DistributionChannel
  files?: Record<string, string | Uint8Array>
  sourceDir?: string
  outDir?: string
  zipPath?: string
  offlineMode?: boolean
  budgetLimitBytes?: number
  dryRun?: boolean
}

export interface PackGameResult {
  ok: boolean
  exitCode: ExitCode
  slug: string
  channel: DistributionChannel
  totalBytes: number
  files: Record<string, string | Uint8Array>
  compliance: ChannelComplianceReport
  writtenToDir: string | null
  zipArchive: Uint8Array | null
  zipBytes: number
  writtenZipPath: string | null
}

export const PACK_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.aisaas',
  '.wrangler',
  '.astro',
  '.vite',
  'build',
  '__MACOSX',
])

export function shouldStripPortalJunkFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/')
  const base = basename(norm)
  if (base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._')) return true
  if (norm.startsWith('__MACOSX/') || norm.includes('/__MACOSX/')) return true
  if (/\.map$/i.test(base)) return true
  if (/\.zip$/i.test(base)) return true
  return false
}

function stripSourceMapComments(content: string, filePath: string): string {
  if (/\.(?:m?js|cjs)$/i.test(filePath)) {
    return content.replace(/\n?\/\/[@#]\s*sourceMappingURL=[^\r\n]+\.map\s*$/gim, '')
  }
  if (/\.css$/i.test(filePath)) {
    return content.replace(/\n?\/\*[@#]\s*sourceMappingURL=[^*]+\.map\s*\*\/\s*$/gim, '')
  }
  return content
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32Bytes(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Deterministic pure-Node PKZIP v2.0 archive builder (strips `.map` & `.DS_Store`, zero external CLI dependencies).
 */
export function buildPortalZipArchive(files: Record<string, string | Uint8Array>): Uint8Array {
  const encoder = new TextEncoder()
  const sortedEntries = Object.entries(files)
    .filter(([relPath]) => !shouldStripPortalJunkFile(relPath))
    .sort(([a], [b]) => a.localeCompare(b))

  const localChunks: Uint8Array[] = []
  const centralChunks: Uint8Array[] = []
  let localOffset = 0

  for (const [rawPath, rawContent] of sortedEntries) {
    const cleanRelPath = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const nameBytes = encoder.encode(cleanRelPath)
    const uncompressed =
      typeof rawContent === 'string' ? encoder.encode(rawContent) : rawContent
    const compressed = deflateRawSync(uncompressed, { level: 9 })
    const useDeflate = compressed.byteLength < uncompressed.byteLength
    const payload = useDeflate ? compressed : uncompressed
    const method = useDeflate ? 8 : 0
    const crc = crc32Bytes(uncompressed)

    // Local File Header (30 bytes + nameBytes + payload)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength)
    const lv = new DataView(localHeader.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, 0x0800, true) // UTF-8 filename bit
    lv.setUint16(8, method, true)
    lv.setUint16(10, 0x0000, true) // fixed DOS time 00:00:00
    lv.setUint16(12, 0x0021, true) // fixed DOS date 1980-01-01
    lv.setUint32(14, crc, true)
    lv.setUint32(18, payload.byteLength, true)
    lv.setUint32(22, uncompressed.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    localHeader.set(nameBytes, 30)

    localChunks.push(localHeader, payload)

    // Central Directory File Header (46 bytes + nameBytes)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength)
    const cv = new DataView(centralHeader.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true) // version made by
    cv.setUint16(6, 20, true) // version needed
    cv.setUint16(8, 0x0800, true) // UTF-8 filename bit
    cv.setUint16(10, method, true)
    cv.setUint16(12, 0x0000, true)
    cv.setUint16(14, 0x0021, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, payload.byteLength, true)
    cv.setUint32(24, uncompressed.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint16(30, 0, true) // extra len
    cv.setUint16(32, 0, true) // comment len
    cv.setUint16(34, 0, true) // disk number
    cv.setUint16(36, 0, true) // internal attrs
    cv.setUint32(38, 0, true) // external attrs
    cv.setUint32(42, localOffset, true)
    centralHeader.set(nameBytes, 46)

    centralChunks.push(centralHeader)
    localOffset += localHeader.byteLength + payload.byteLength
  }

  const centralSize = centralChunks.reduce((sum, c) => sum + c.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, sortedEntries.length, true)
  ev.setUint16(10, sortedEntries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, localOffset, true)
  ev.setUint16(20, 0, true)

  const totalZipBytes = localOffset + centralSize + eocd.byteLength
  const archive = new Uint8Array(totalZipBytes)
  let cursor = 0
  for (const chunk of localChunks) {
    archive.set(chunk, cursor)
    cursor += chunk.byteLength
  }
  for (const chunk of centralChunks) {
    archive.set(chunk, cursor)
    cursor += chunk.byteLength
  }
  archive.set(eocd, cursor)
  return archive
}

export interface PackedFileSummary {
  path: string
  bytes: number
}

export function summarizePackedFiles(
  files: Record<string, string | Uint8Array>,
  maxSampleFiles = 25,
): {
  file_count: number
  total_bytes: number
  files: PackedFileSummary[]
  sample_files: PackedFileSummary[]
  truncated: boolean
} {
  const entries: PackedFileSummary[] = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => ({
      path,
      bytes: byteLengthUtf8(content),
    }))
  const total_bytes = entries.reduce((sum, item) => sum + item.bytes, 0)
  const truncated = entries.length > maxSampleFiles
  const sample_files = entries.slice(0, maxSampleFiles)
  return {
    file_count: entries.length,
    total_bytes,
    files: sample_files,
    sample_files,
    truncated,
  }
}

function readFilesRecursively(rootDir: string, baseDir: string = rootDir): Record<string, string | Uint8Array> {
  const result: Record<string, string | Uint8Array> = {}
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (PACK_IGNORED_DIRS.has(entry.name)) continue
      const full = join(rootDir, entry.name)
      Object.assign(result, readFilesRecursively(full, baseDir))
    } else if (entry.isFile()) {
      const full = join(rootDir, entry.name)
      const rel = relative(baseDir, full).replace(/\\/g, '/')
      if (shouldStripPortalJunkFile(rel)) continue
      result[rel] = isTextAsset(rel) ? readFileSync(full, 'utf8') : readFileSync(full)
    }
  }
  return result
}

export function packGameForChannel(input: PackGameInput): PackGameResult {
  const rules = CHANNEL_PACK_RULES[input.channel]
  const rawFiles: Record<string, string | Uint8Array> = input.files
    ? { ...input.files }
    : input.sourceDir && existsSync(input.sourceDir)
      ? readFilesRecursively(input.sourceDir)
      : {}

  const packedFiles: Record<string, string | Uint8Array> = {}
  for (const [filePath, content] of Object.entries(rawFiles)) {
    if (shouldStripPortalJunkFile(filePath)) continue
    if (typeof content === 'string' && /\.html?$/i.test(filePath) && rules.stripSiteShell) {
      packedFiles[filePath] = stripSiteShellAndExternalFonts(content)
    } else if (typeof content === 'string') {
      packedFiles[filePath] = stripSourceMapComments(content, filePath)
    } else {
      packedFiles[filePath] = content
    }
  }

  if (rules.requireXhsShim && typeof packedFiles['game.js'] === 'string') {
    const { content } = injectXhsCompatShim(packedFiles['game.js'])
    packedFiles['game.js'] = content
  }

  const compliance = validateChannelCompliance(packedFiles, input.channel, {
    offlineMode: input.offlineMode,
    budgetLimitBytes: input.budgetLimitBytes,
  })

  let writtenToDir: string | null = null
  if (compliance.ok && input.outDir && !input.dryRun) {
    mkdirSync(input.outDir, { recursive: true })
    for (const [relPath, content] of Object.entries(packedFiles)) {
      const target = join(input.outDir, relPath)
      mkdirSync(dirname(target), { recursive: true })
      if (typeof content === 'string') {
        writeFileSync(target, content, 'utf8')
      } else {
        writeFileSync(target, content)
      }
    }
    writtenToDir = input.outDir
  }

  const shouldBuildZip =
    compliance.ok && (!isMiniGameChannel(input.channel) || Boolean(input.zipPath))
  const zipArchive = shouldBuildZip ? buildPortalZipArchive(packedFiles) : null
  const zipBytes = zipArchive ? zipArchive.byteLength : 0
  let writtenZipPath: string | null = null
  if (zipArchive && !input.dryRun) {
    const resolvedZipTarget =
      input.zipPath ??
      (input.outDir ? join(input.outDir, `${input.slug}-${input.channel}.zip`) : null)
    if (resolvedZipTarget) {
      mkdirSync(dirname(resolvedZipTarget), { recursive: true })
      writeFileSync(resolvedZipTarget, zipArchive)
      writtenZipPath = resolvedZipTarget
    }
  }

  return {
    ok: compliance.ok,
    exitCode: compliance.exitCode,
    slug: input.slug,
    channel: input.channel,
    totalBytes: compliance.totalBytes,
    files: packedFiles,
    compliance,
    writtenToDir,
    zipArchive,
    zipBytes,
    writtenZipPath,
  }
}
