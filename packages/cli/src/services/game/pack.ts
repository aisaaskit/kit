import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix, relative, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { EXIT_CODES, type ExitCode } from '@aisaaskit/contracts'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import {
  evaluatePackageBudget,
  injectXhsCompatShim,
  measureFilesPackageBytes,
  MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
  MINIGAME_TOTAL_PACKAGE_BUDGET_BYTES,
  resolveMiniGamePackageLimits,
} from './build.js'
import { isMiniGameChannel, type DistributionChannel } from '@aisaaskit/game-sdk'

export interface ChannelPackRules {
  channel: DistributionChannel
  stripSiteShell: boolean
  stripExternalFonts: boolean
  noOutbound: boolean
  noCrossPromo: boolean
  forbidDirectLocalStorage: boolean
  offlineZeroExternalRequests: boolean
  maxMainPackageBytes: number | null
  maxTotalPackageBytes?: number | null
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
    maxMainPackageBytes: resolveMiniGamePackageLimits('wx').maxMainBytes,
    maxTotalPackageBytes: resolveMiniGamePackageLimits('wx').maxTotalBytes,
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
    maxMainPackageBytes: resolveMiniGamePackageLimits('tt').maxMainBytes,
    maxTotalPackageBytes: resolveMiniGamePackageLimits('tt').maxTotalBytes,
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
    maxMainPackageBytes: resolveMiniGamePackageLimits('xhs').maxMainBytes,
    maxTotalPackageBytes: resolveMiniGamePackageLimits('xhs').maxTotalBytes,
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
  mainBytes: number
  subpackageBytes: number
  totalBytes: number
  violations: ChannelComplianceViolation[]
}

const SITE_SHELL_OPEN_TAG_RE =
  /<(header|nav|footer|aside|section|div|p|script|link|a)\b[^>]*\bdata-site-(?:shell|nav|footer|header)\b[^>]*>/gi
const VOID_HTML_TAGS = new Set(['link', 'meta', 'img', 'br', 'hr', 'input', 'source'])

/**
 * Strips `<header|nav|footer|aside|section|div|p|script|link|a data-site-shell|nav|footer|header>` blocks
 * using depth-counted same-tag matching so nested containers (e.g. `<div><div>...</div></div>`)
 * never truncate early and leak trailing links/markup.
 */
function stripTaggedSiteShellBlocks(html: string): string {
  let out = ''
  let cursor = 0
  SITE_SHELL_OPEN_TAG_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = SITE_SHELL_OPEN_TAG_RE.exec(html)) !== null) {
    const startIdx = match.index
    const openTag = match[0]
    const tagName = match[1].toLowerCase()
    const afterOpenIdx = startIdx + openTag.length

    if (/\/>\s*$/.test(openTag) || VOID_HTML_TAGS.has(tagName)) {
      out += html.slice(cursor, startIdx)
      cursor = afterOpenIdx
      continue
    }

    const tagTokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi')
    tagTokenRe.lastIndex = afterOpenIdx
    let depth = 1
    let closeEndIdx = -1
    let tok: RegExpExecArray | null
    while ((tok = tagTokenRe.exec(html)) !== null) {
      const isClosing = Boolean(tok[1])
      const isSelfClosing = !isClosing && /\/>\s*$/.test(tok[0])
      if (isSelfClosing) continue
      depth += isClosing ? -1 : 1
      if (depth === 0) {
        closeEndIdx = tok.index + tok[0].length
        break
      }
    }

    if (closeEndIdx === -1) {
      // Unclosed tag: leave untouched to avoid corrupting the rest of the document
      continue
    }

    out += html.slice(cursor, startIdx)
    cursor = closeEndIdx
    SITE_SHELL_OPEN_TAG_RE.lastIndex = closeEndIdx
  }

  out += html.slice(cursor)
  return out
}

/**
 * Strips site shell blocks (<header/nav/footer data-site-shell>, site analytics/adsense)
 * and external font links (Google Fonts) when packaging standalone portal/mini-game builds.
 */
export function stripSiteShellAndExternalFonts(html: string): string {
  let out = stripTaggedSiteShellBlocks(html)
  // Strip multi-game portal comment-fenced shell blocks (PWA head & SEO play-about footer)
  out = out.replace(/<!--\s*PWA_HEAD\s*-->[\s\S]*?<!--\s*\/PWA_HEAD\s*-->/gi, '')
  out = out.replace(/<!--\s*PLAY_ABOUT\s*-->[\s\S]*?<!--\s*\/PLAY_ABOUT\s*-->/gi, '')
  // Strip untagged portal topbar / site-header blocks
  out = out.replace(
    /<header\b[^>]*\bclass=["'][^"']*\b(?:site-header|topbar)\b[^"']*["'][^>]*>[\s\S]*?<\/header>/gi,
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
  // Strip AdSense, GA4 & Cloudflare Web Analytics beacon scripts (external tags + inline beacon injector)
  out = out.replace(
    /<script[^>]+src=["']https?:\/\/(?:pagead2\.googlesyndication\.com|www\.googletagmanager\.com|static\.cloudflareinsights\.com)[^"']*["'][^>]*><\/script>/gi,
    '',
  )
  out = out.replace(
    /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?static\.cloudflareinsights\.com\/beacon\.min\.js(?:(?!<\/script>)[\s\S])*?<\/script>/gi,
    '',
  )
  // Strip root-absolute portal chrome scripts & stylesheets
  out = out.replace(
    /<script\b[^>]*\bsrc=["']\/(?:analytics\.js|catalog\.js|auth(?:-config)?\.js|monetization(?:-config)?\.js|shared\/(?:game-switcher|daily|daily-picks|next-games|round-end|chaos-meta|play-bridge|checkout-[^"'?]+|practice-book-client|ga4)\.m?js)(?:\?[^"']*)?["'][^>]*><\/script>/gi,
    '',
  )
  out = out.replace(
    /<link\b[^>]*\bhref=["']\/(?:manifest\.webmanifest|favicon\.ico|media\/pwa\/[^"'?]+|shared\/(?:game-switcher|play-about|chaos-meta)\.css)(?:\?[^"']*)?["'][^>]*>/gi,
    '',
  )
  // Neutralize brand link, keep reload button in-package, and drop cross-game portal nav anchors/slots
  out = out.replace(
    /<a\b[^>]*\bclass=["'][^"']*\bbrand\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi,
    '<span class="brand">$1</span>',
  )
  out = out.replace(
    /<a\b([^>]*)\bhref=["']\/games\/[^"']+\/play\/["']([^>]*\bdata-game-boot-reload\b[^>]*)>/gi,
    '<a$1href="index.html"$2>',
  )
  out = out.replace(
    /<a\b[^>]*\bhref=["']\/(?:games|tools|account|about|privacy|terms|support)(?:\/|\.html|$)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,
    '',
  )
  out = out.replace(
    /<div\b[^>]*\b(?:data-ad-slot|data-re-next|data-re-more)\b[^>]*><\/div>/gi,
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
  'https://github.com/cocos/cocos-engine/blob/',
  'https://git.io/JvFET#',
  'https://phaser.io',
  'http://phaser.io',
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
  const before = source.slice(Math.max(0, matchIndex - 1400), matchIndex)
  const nearBefore = source.slice(Math.max(0, matchIndex - 160), matchIndex)
  const matched = source.slice(matchIndex, matchIndex + matchLength)
  const after = source.slice(matchIndex + matchLength, Math.min(source.length, matchIndex + matchLength + 160))
  if (NETWORK_SINK_BEFORE_RE.test(nearBefore)) {
    return false
  }
  if (/\bclipboard\s*\.\s*writeText\s*\([^)]*$/i.test(nearBefore)) {
    return true
  }
  if (
    /\b(?:shareText|formatShareCard|copyShareText|SHARE_URL|shareUrl|buildShare|copyShare|dailyShare)\b/i.test(
      before,
    ) ||
    /(?:Play(?:\s+free)?:\s*)$/i.test(nearBefore) ||
    /^https?:\/\/[^/]+\/games\/[a-z0-9-]*\/?(?:play\/?)?$/i.test(matched) ||
    /[?&](?:utm_source=share|challenge=|mode=(?:daily|practice))\b/i.test(matched) ||
    /\+\s*PLAY_PATH\b/.test(after)
  ) {
    return true
  }
  if (/^\s*["'`]\s*\]\s*\.\s*join\s*\(\s*(?:["']\\n["']|`(?:\r?\n|\\n)`)\s*\)/.test(after)) {
    return true
  }
  if (/(?:\\n|\r?\n)\s*$/.test(nearBefore) && /["'`][^"'`]*$/.test(nearBefore)) {
    return true
  }
  return false
}

function stripHtmlAndInlineScriptComments(html: string): string {
  const scriptRe = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi
  let out = ''
  let lastIdx = 0
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(html)) !== null) {
    out += html.slice(lastIdx, match.index).replace(/<!--[\s\S]*?-->/g, '')
    const openTag = match[1]!
    const body = match[2]!
    const closeTag = match[3]!
    const isJsonScript = /\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(openTag)
    out += openTag + (isJsonScript ? body : stripJsCommentsPreservingLines(body)) + closeTag
    lastIdx = match.index + match[0].length
  }
  out += html.slice(lastIdx).replace(/<!--[\s\S]*?-->/g, '')
  return out
}

function stripCommentsForStaticChannelScan(content: string, filePath?: string): string {
  if (!filePath) return content
  if (/\.css$/i.test(filePath)) {
    return content.replace(/\/\*[\s\S]*?\*\//g, '')
  }
  if (/\.html?$/i.test(filePath)) {
    return stripHtmlAndInlineScriptComments(content)
  }
  if (/\.(?:m?js|cjs|ts)$/i.test(filePath)) {
    return stripJsCommentsPreservingLines(content)
  }
  return content
}

function preprocessForExternalUrlScan(content: string, filePath?: string): string {
  if (!filePath) return content
  const stripped = stripCommentsForStaticChannelScan(content, filePath)
  if (/\.html?$/i.test(filePath)) {
    return stripped
      .replace(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<meta\b[^>]*>/gi, '')
      .replace(/<link\b[^>]*\brel=["'](?:canonical|alternate|author|license)["'][^>]*>/gi, '')
  }
  return stripped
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
  options: {
    offlineMode?: boolean
    budgetLimitBytes?: number
    totalBudgetLimitBytes?: number
  } = {},
): ChannelComplianceReport {
  const rules = CHANNEL_PACK_RULES[channel]
  const violations: ChannelComplianceViolation[] = []
  const pkgSizes = measureFilesPackageBytes(files)
  const { mainBytes, subpackageBytes, totalBytes } = pkgSizes

  for (const [filePath, rawContent] of Object.entries(files)) {
    if (!isTextAsset(filePath)) continue
    const content =
      typeof rawContent === 'string' ? rawContent : new TextDecoder().decode(rawContent)
    const scannedContent = stripCommentsForStaticChannelScan(content, filePath)

    // 1. External fonts leak check
    if (rules.stripExternalFonts && /fonts\.(?:googleapis|gstatic)\.com/i.test(scannedContent)) {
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
      /\blocalStorage\b/.test(scannedContent)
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
      const outboundAnchor = /<a\b[^>]*\bhref=["']https?:\/\/[^"']+["'][^>]*>/i.exec(scannedContent)
      const windowOpen = /\bwindow\.open\s*\(\s*["']https?:\/\//i.exec(scannedContent)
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
        /\bdata-cross-promo\b/i.test(scannedContent) ||
        /\bclass=["'][^"']*(?:play-next|more-games|cross-promo)[^"']*["']/i.test(scannedContent) ||
        /<a\b[^>]*\bhref=["']\/games\/[^"']+["']/i.test(scannedContent)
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
      const urls = extractExternalUrls(scannedContent, filePath)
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

  // 6. Mini-game primary package (4.00 MB) & total package (max_total_bytes, e.g. 30.00 MB) checks
  if (isMiniGameChannel(channel) || rules.maxMainPackageBytes !== null) {
    const channelLimits = resolveMiniGamePackageLimits(channel)
    const mainLimit =
      options.budgetLimitBytes ??
      rules.maxMainPackageBytes ??
      channelLimits.maxMainBytes ??
      MINIGAME_MAIN_PACKAGE_BUDGET_BYTES
    const mainBudget = evaluatePackageBudget(mainBytes, mainLimit)
    if (!mainBudget.pass) {
      violations.push({
        code: 'MINIGAME_BUDGET_EXCEEDED',
        severity: 'error',
        file: '.',
        message: `Main package size ${mainBudget.mb} MB exceeds ${mainBudget.limitMb} MB main budget for channel "${channel}"`,
        details: {
          scope: 'main',
          bytes: mainBudget.bytes,
          limitBytes: mainBudget.limitBytes,
          mainBytes,
          subpackageBytes,
          totalBytes,
        },
      })
    }

    const totalLimit =
      options.totalBudgetLimitBytes ??
      Math.max(
        rules.maxTotalPackageBytes ?? channelLimits.maxTotalBytes ?? MINIGAME_TOTAL_PACKAGE_BUDGET_BYTES,
        mainLimit,
      )
    const totalBudget = evaluatePackageBudget(totalBytes, totalLimit)
    if (!totalBudget.pass) {
      violations.push({
        code: 'MINIGAME_BUDGET_EXCEEDED',
        severity: 'error',
        file: '.',
        message: `Total package size ${totalBudget.mb} MB exceeds ${totalBudget.limitMb} MB total budget for channel "${channel}"`,
        details: {
          scope: 'total',
          bytes: totalBudget.bytes,
          limitBytes: totalBudget.limitBytes,
          mainBytes,
          subpackageBytes,
          totalBytes,
        },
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
    mainBytes,
    subpackageBytes,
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
  injectBridge?: boolean
  budgetLimitBytes?: number
  totalBudgetLimitBytes?: number
  dryRun?: boolean
}

export interface PackGameResult {
  ok: boolean
  exitCode: ExitCode
  slug: string
  channel: DistributionChannel
  mainBytes: number
  subpackageBytes: number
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
  const norm = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const base = basename(norm)
  if (base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._')) return true
  if (base === 'playtest.json' || norm === 'games.json') return true
  if (
    /^shared\/(?:game-switcher|checkout-context|checkout-intent-client|daily|daily-picks|next-games|chaos-meta|play-bridge|practice-book-client|ga4)\./i.test(
      norm,
    )
  ) {
    return true
  }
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

const OFFLINE_H5_ADS_STUB = [
  'export function initH5Ads() { return { ready: false }; }',
  'export function showInterstitial(_opts, done) { if (typeof done === "function") done({ shown: false }); return Promise.resolve({ shown: false }); }',
  'export function requestAdBreak(_opts, done) { if (typeof done === "function") done({ shown: false }); return Promise.resolve({ shown: false }); }',
  'export function createH5AdsController() { return { init: initH5Ads, break: requestAdBreak, reward: requestAdBreak }; }',
  'export default { initH5Ads, showInterstitial, requestAdBreak, createH5AdsController };',
  '',
].join('\n')

const PORTAL_STORAGE_BRIDGE_SHIM = [
  '(function () {',
  '  if (globalThis.__AISAAS_PORTAL_STORAGE__) return;',
  '  var mem = new Map();',
  '  function getBridge() {',
  '    return globalThis.bridge || globalThis.PlaygamaBridge || null;',
  '  }',
  '  globalThis.__AISAAS_PORTAL_STORAGE__ = {',
  '    get length() { return mem.size; },',
  '    key: function (idx) { return Array.from(mem.keys())[idx] ?? null; },',
  '    getItem: function (k) {',
  '      var key = String(k);',
  '      return mem.has(key) ? mem.get(key) : null;',
  '    },',
  '    setItem: function (k, v) {',
  '      var key = String(k), val = String(v);',
  '      mem.set(key, val);',
  '      var b = getBridge();',
  '      if (b && b.storage && typeof b.storage.set === "function") {',
  '        try { b.storage.set(key, val); } catch (_e) {}',
  '      }',
  '    },',
  '    removeItem: function (k) {',
  '      var key = String(k);',
  '      mem.delete(key);',
  '      var b = getBridge();',
  '      if (b && b.storage && typeof b.storage.delete === "function") {',
  '        try { b.storage.delete(key); } catch (_e) {}',
  '      }',
  '    },',
  '    clear: function () { mem.clear(); }',
  '  };',
  '})();',
  '',
].join('\n')

function resolvePortalSiteRoot(sourceDir: string | undefined): string | null {
  if (!sourceDir) return null
  const abs = resolve(sourceDir)
  let cur = abs
  for (let i = 0; i < 5; i++) {
    const parent = dirname(cur)
    if (parent === cur) break
    if (existsSync(join(parent, 'games.json')) && existsSync(join(parent, 'shared'))) {
      return parent
    }
    cur = parent
  }
  return null
}

const KEPT_ROOT_RUNTIME_ASSETS = [
  'game-boot.js',
  'game-boot.css',
  'shared/game-music.js',
  'shared/round-end.css',
] as const

function bundlePortalSharedAssets(
  packedFiles: Record<string, string | Uint8Array>,
  sourceDir: string | undefined,
): void {
  const siteRoot = resolvePortalSiteRoot(sourceDir)
  if (!siteRoot || !sourceDir) return
  const absSourceDir = resolve(sourceDir)

  // 1. Copy root-referenced runtime helpers (game-boot, game-music, round-end.css) and make relative
  const indexHtml = packedFiles['index.html']
  if (typeof indexHtml === 'string') {
    let html = indexHtml
    for (const relAsset of KEPT_ROOT_RUNTIME_ASSETS) {
      const escaped = relAsset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const attrRe = new RegExp(`((?:src|href)=["'])\\/(${escaped}(?:\\?[^"']*)?["'])`, 'gi')
      if (attrRe.test(html)) {
        const diskPath = join(siteRoot, relAsset)
        if (existsSync(diskPath) && !(relAsset in packedFiles)) {
          packedFiles[relAsset] = readFileSync(diskPath, 'utf8')
        }
        html = html.replace(attrRe, '$1$2')
      }
    }
    packedFiles['index.html'] = html
  }

  // 2. Bundle relative imports into `<siteRoot>/shared/*.mjs` into package-local `shared/*.mjs`
  const importRe = /(\bimport\s*(?:[\w*{}\s,]+\s*from\s*)?|\bexport\s+[\w*{}\s,]+\s+from\s+|\bimport\s*\(\s*)(['"])(\.\.\/[^'"]+)\2/g
  const queue = Object.keys(packedFiles).filter((p) => /\.(?:m?js)$/i.test(p))
  const visited = new Set<string>(queue)

  while (queue.length > 0) {
    const pkgPath = queue.shift()!
    const raw = packedFiles[pkgPath]
    if (typeof raw !== 'string') continue
    const diskDir = pkgPath.startsWith('shared/')
      ? join(siteRoot, posix.dirname(pkgPath))
      : join(absSourceDir, posix.dirname(pkgPath))

    const rewritten = raw.replace(importRe, (full, lead: string, quote: string, spec: string) => {
      const [specPath, query = ''] = spec.split(/(\?.*)$/)
      const targetAbs = resolve(diskDir, specPath)
      const relToSite = relative(siteRoot, targetAbs).replace(/\\/g, '/')
      if (!relToSite.startsWith('shared/')) {
        return full
      }
      if (!(relToSite in packedFiles)) {
        if (relToSite === 'shared/h5-ads.mjs') {
          packedFiles[relToSite] = OFFLINE_H5_ADS_STUB
        } else if (existsSync(targetAbs)) {
          packedFiles[relToSite] = stripSourceMapComments(readFileSync(targetAbs, 'utf8'), relToSite)
        } else {
          return full
        }
      }
      if (!visited.has(relToSite)) {
        visited.add(relToSite)
        queue.push(relToSite)
      }
      let nextRel = posix.relative(posix.dirname(pkgPath), relToSite)
      if (!nextRel.startsWith('.')) nextRel = `./${nextRel}`
      return `${lead}${quote}${nextRel}${query}${quote}`
    })

    if (rewritten !== raw) {
      packedFiles[pkgPath] = rewritten
    }
  }
}

function rewriteDirectLocalStorageRefs(code: string): string {
  return code
    .replace(/\b(?:window|globalThis|self)\.localStorage\b/g, 'globalThis.__AISAAS_PORTAL_STORAGE__')
    .replace(/(?<![.\w$])localStorage(?![\w$:])/g, 'globalThis.__AISAAS_PORTAL_STORAGE__')
    .replace(/\.localStorage\b/g, '.__portalLocalStorage')
    .replace(/\blocalStorage(\s*:)/g, '__portalLocalStorage$1')
    .replace(/(['"])localStorage\1/g, '$1__portalLocalStorage$1')
}

function injectPortalStorageBridge(packedFiles: Record<string, string | Uint8Array>): void {
  const shimName = 'aisaas-portal-bridge.js'
  packedFiles[shimName] = PORTAL_STORAGE_BRIDGE_SHIM
  for (const [filePath, raw] of Object.entries(packedFiles)) {
    if (filePath === shimName || typeof raw !== 'string') continue
    if (/\.(?:m?js|cjs|ts)$/i.test(filePath)) {
      if (/\blocalStorage\b/.test(raw)) {
        packedFiles[filePath] = rewriteDirectLocalStorageRefs(raw)
      }
    } else if (/\.html?$/i.test(filePath)) {
      let html = raw.replace(
        /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
        (full, openTag: string, body: string, closeTag: string) => {
          if (/\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(openTag)) return full
          return openTag + rewriteDirectLocalStorageRefs(body) + closeTag
        },
      )
      const relPrefix = posix.dirname(filePath) === '.' ? '.' : posix.relative(posix.dirname(filePath), '.')
      const scriptTag = `<script src="${relPrefix}/${shimName}"></script>`
      if (!html.includes(shimName)) {
        if (/<head\b[^>]*>/i.test(html)) {
          html = html.replace(/(<head\b[^>]*>)/i, `$1\n  ${scriptTag}`)
        } else {
          html = `${scriptTag}\n${html}`
        }
      }
      packedFiles[filePath] = html
    }
  }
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

  if (rules.stripSiteShell && input.sourceDir) {
    bundlePortalSharedAssets(packedFiles, input.sourceDir)
  }

  if (input.injectBridge === true) {
    injectPortalStorageBridge(packedFiles)
  }

  if (rules.requireXhsShim && typeof packedFiles['game.js'] === 'string') {
    const { content } = injectXhsCompatShim(packedFiles['game.js'])
    packedFiles['game.js'] = content
  }

  const compliance = validateChannelCompliance(packedFiles, input.channel, {
    offlineMode: input.offlineMode,
    budgetLimitBytes: input.budgetLimitBytes,
    totalBudgetLimitBytes: input.totalBudgetLimitBytes,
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
    mainBytes: compliance.mainBytes,
    subpackageBytes: compliance.subpackageBytes,
    totalBytes: compliance.totalBytes,
    files: packedFiles,
    compliance,
    writtenToDir,
    zipArchive,
    zipBytes,
    writtenZipPath,
  }
}
