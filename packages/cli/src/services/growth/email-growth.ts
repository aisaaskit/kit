import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  RECONCILING_REQUIRED,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
} from '../../core/console-client.js'
import { CliExecutionError, errorResult, okResult } from '../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../core/project-paths.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'
import {
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../../core/wrangler.js'
import { parseJsonc } from '../../core/yaml.js'
import {
  gmailCreateDraft,
  gmailGetProfile,
  gmailGetThread,
  gmailSendMessage,
  MAIL_USER_AGENT,
  resolveGmailToken,
  validateMailAddressHeader,
} from './mail.js'
import {
  classifyThreadMessages,
  countCampaignSendsToday,
  countOutreachSendsToday,
  daysSince,
  extractBareEmailAddress,
  getGlobalAccountDailyCount,
  getGlobalLastGmailAccount,
  listOutreachEntriesFromConsole,
  readOutreachLedger,
  recordGlobalAccountSend,
  resolveOutreachLedgerPath,
  syncOutreachEntryToConsole,
  utcDayKey,
  withFileLock,
  writeOutreachLedger,
  type CampaignEmailKind,
  type CampaignSendEntry,
  type ConsoleOutreachListResult,
  type ConsoleOutreachSyncResult,
  type LifecycleEmailKind,
  type OutreachAngle,
  type OutreachEntryStatus,
  type OutreachLedger,
  type OutreachLedgerEntry,
} from './outreach-ledger.js'
import { buildTrackedUrl, resolvePromoteAppContext, slugifyCampaign } from './promote.js'

export {
  classifyThreadMessages,
  extractBareEmailAddress,
  listOutreachEntriesFromConsole,
  readOutreachLedger,
  resolveOutreachLedgerPath,
  syncOutreachEntryToConsole,
  withFileLock,
  writeOutreachLedger,
  type CampaignEmailKind,
  type CampaignSendEntry,
  type ConsoleOutreachListResult,
  type ConsoleOutreachSyncResult,
  type LifecycleEmailKind,
  type OutreachAngle,
  type OutreachEntryStatus,
  type OutreachLedger,
  type OutreachLedgerEntry,
}

function isPostDispatchNetworkTimeout(err: unknown): boolean {
  if (err instanceof CliExecutionError) {
    if (
      err.exitCode === EXIT_CODES.TIMEOUT ||
      err.code === 'GMAIL_TIMEOUT' ||
      err.code === 'RESEND_TIMEOUT'
    ) {
      return true
    }
  }
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return true
    if (/\btimed?\s*out\b/i.test(err.message)) return true
  }
  return false
}

export interface OutreachTarget {
  rank: number
  domain: string
  citations: number
  authority: number | null
  source_type: 'third_party_source' | 'ai_source' | 'high_citation_domain'
  sample_url: string | null
  suggested_angle: OutreachAngle
  suggested_contact: string
  email_confidence: 'guessed'
  verified: false
  utm_preview: string
  rationale: string
}

export interface LifecycleEmailTemplate {
  kind: LifecycleEmailKind
  project_id: string
  product_name: string
  campaign: string
  subject: string
  preheader: string
  cta_label: string
  cta_url: string
  text_body: string
  html_body: string
}

const KNOWN_DIRECTORY_DOMAINS = new Set([
  'saashub.com',
  'alternativeto.net',
  'g2.com',
  'capterra.com',
  'producthunt.com',
  'toolify.ai',
  'futurepedia.io',
  'theresanaiforthat.com',
  'betalist.com',
  'uneed.best',
  'saasearch.io',
  'glama.ai',
  'pulsemcp.com',
  'smithery.ai',
  'mcp.so',
  'mcptry.com',
  'sourceforge.net',
  'slashdot.org',
  'getapp.com',
  'softwareadvice.com',
])

const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const EMAIL_TLD_RE = /^[a-z]{2,63}$/

export function isValidEmailAddress(raw: string): boolean {
  if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) return false
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized.length > 254 || /\s/.test(normalized)) return false
  const atIndex = normalized.indexOf('@')
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false
  const local = normalized.slice(0, atIndex)
  const domain = normalized.slice(atIndex + 1)
  if (local.length === 0 || local.length > 64 || domain.length === 0) return false
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  if (!EMAIL_LOCAL_RE.test(local)) return false
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!EMAIL_DOMAIN_LABEL_RE.test(label)) return false
  }
  return EMAIL_TLD_RE.test(labels[labels.length - 1]!)
}

function resolveRemoteEnv(
  ctx: CommandContext,
  fallback: 'sandbox' | 'production' = 'production',
): 'sandbox' | 'production' {
  const raw = ctx.env ?? getStringFlag(ctx.flags, 'env')
  return raw === 'sandbox' ? 'sandbox' : fallback
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1, max = 500): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    return new URL(withProto).hostname.replace(/^www\./, '')
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./, '')
      .split('/')[0]
      .split('?')[0]
      .trim()
  }
}

function extractDomainFromEmail(email: string): string {
  const idx = email.lastIndexOf('@')
  if (idx < 0) return ''
  return email.slice(idx + 1).trim().toLowerCase()
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

function suggestAngleForDomain(
  domain: string,
  sourceType: OutreachTarget['source_type'],
): OutreachAngle {
  if (KNOWN_DIRECTORY_DOMAINS.has(domain)) return 'directory'
  if (sourceType === 'ai_source') return 'geo_citation'
  if (/\b(blog|news|magazine|review|guide|wiki|docs)\b/i.test(domain)) return 'geo_citation'
  if (/\b(directory|list|hub|catalog|tools|index)\b/i.test(domain)) return 'directory'
  return sourceType === 'third_party_source' ? 'geo_citation' : 'partnership'
}

export function extractOutreachTargetsFromSeoPayload(
  seoData: Record<string, unknown>,
  opts: {
    projectId: string
    siteUrl: string
    ownDomain?: string
    campaign: string
    limit: number
  },
): OutreachTarget[] {
  const openseo = asRecord(seoData.openseo)
  const geoIntel = asRecord(openseo.geo_intelligence)
  const geoSweep = asRecord(seoData.geo_sweep)
  const openseoGeoSweep = asRecord(openseo.geo_sweep)
  const geo = asRecord(seoData.geo)

  // Priority: canonical Console `/seo` payload shapes (`openseo.geo_intelligence.*`, `geo_sweep.*`),
  // followed by legacy fallback fields for backward compatibility.
  const buckets: Array<{
    sourceType: OutreachTarget['source_type']
    items: unknown[]
  }> = [
    {
      sourceType: 'ai_source',
      items: [
        ...(Array.isArray(geoIntel.top_sources) ? geoIntel.top_sources : []),
        ...(Array.isArray(geoSweep.top_cited_urls) ? geoSweep.top_cited_urls : []),
        ...(Array.isArray(openseoGeoSweep.top_cited_urls) ? openseoGeoSweep.top_cited_urls : []),
        ...(Array.isArray(openseo.ai_sources) ? openseo.ai_sources : []),
        ...(Array.isArray(seoData.ai_sources) ? seoData.ai_sources : []),
        ...(Array.isArray(openseo.ai_citations) ? openseo.ai_citations : []),
        ...(Array.isArray(seoData.ai_citations) ? seoData.ai_citations : []),
        ...(Array.isArray(geo.ai_sources) ? geo.ai_sources : []),
      ],
    },
    {
      sourceType: 'third_party_source',
      items: [
        ...(Array.isArray(geoIntel.competitors) ? geoIntel.competitors : []),
        ...(Array.isArray(geoSweep.top_competitor_domains) ? geoSweep.top_competitor_domains : []),
        ...(Array.isArray(openseoGeoSweep.top_competitor_domains)
          ? openseoGeoSweep.top_competitor_domains
          : []),
        ...(Array.isArray(openseo.third_party_sources) ? openseo.third_party_sources : []),
        ...(Array.isArray(seoData.third_party_sources) ? seoData.third_party_sources : []),
        ...(Array.isArray(geo.third_party_sources) ? geo.third_party_sources : []),
      ],
    },
    {
      sourceType: 'high_citation_domain',
      items: [
        ...(Array.isArray(openseo.high_citation_domains) ? openseo.high_citation_domains : []),
        ...(Array.isArray(seoData.high_citation_domains) ? seoData.high_citation_domains : []),
        ...(Array.isArray(openseo.top_domains) ? openseo.top_domains : []),
        ...(Array.isArray(seoData.top_domains) ? seoData.top_domains : []),
        ...(Array.isArray(openseo.citation_domains) ? openseo.citation_domains : []),
        ...(Array.isArray(seoData.citation_domains) ? seoData.citation_domains : []),
      ],
    },
  ]

  const ownDomain = opts.ownDomain ? normalizeDomain(opts.ownDomain) : normalizeDomain(opts.siteUrl)

  interface Acc {
    domain: string
    citations: number
    authority: number | null
    sourceType: OutreachTarget['source_type']
    sampleUrl: string | null
  }
  const byDomain = new Map<string, Acc>()

  for (const bucket of buckets) {
    for (const rawItem of bucket.items) {
      let domain = ''
      let citations = 1
      let authority: number | null = null
      let sampleUrl: string | null = null

      if (typeof rawItem === 'string') {
        domain = normalizeDomain(rawItem)
        if (/^https?:\/\//i.test(rawItem)) sampleUrl = rawItem.trim()
      } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
        const rec = rawItem as Record<string, unknown>
        const rawDomain =
          (typeof rec.domain === 'string' && rec.domain) ||
          (typeof rec.host === 'string' && rec.host) ||
          (typeof rec.source_domain === 'string' && rec.source_domain) ||
          (typeof rec.url === 'string' && rec.url) ||
          (typeof rec.sample_url === 'string' && rec.sample_url) ||
          (typeof rec.name === 'string' && rec.name) ||
          ''
        domain = normalizeDomain(rawDomain)

        const rawUrl =
          (typeof rec.sample_url === 'string' && rec.sample_url) ||
          (typeof rec.url === 'string' && rec.url) ||
          (typeof rec.page_url === 'string' && rec.page_url) ||
          (Array.isArray(rec.urls) && typeof rec.urls[0] === 'string' ? rec.urls[0] : '') ||
          ''
        if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
          sampleUrl = rawUrl.trim()
        }

        const citRaw =
          rec.citations ??
          rec.citation_count ??
          rec.ai_citations ??
          rec.mentions ??
          rec.count ??
          rec.hits
        if (typeof citRaw === 'number' && Number.isFinite(citRaw) && citRaw > 0) {
          citations = Math.trunc(citRaw)
        } else if (typeof citRaw === 'string' && Number.isFinite(Number(citRaw))) {
          citations = Math.max(1, Math.trunc(Number(citRaw)))
        }

        const drRaw = rec.dr ?? rec.domain_rating ?? rec.authority ?? rec.da ?? rec.score
        if (typeof drRaw === 'number' && Number.isFinite(drRaw)) {
          authority = Math.round(drRaw)
        }
      }

      if (!domain || !domain.includes('.')) continue
      if (ownDomain && (domain === ownDomain || domain.endsWith(`.${ownDomain}`))) continue

      const existing = byDomain.get(domain)
      if (existing) {
        existing.citations = Math.max(existing.citations, citations)
        if (authority !== null) {
          existing.authority = existing.authority !== null ? Math.max(existing.authority, authority) : authority
        }
        if (!existing.sampleUrl && sampleUrl) existing.sampleUrl = sampleUrl
        if (existing.sourceType === 'high_citation_domain' && bucket.sourceType !== 'high_citation_domain') {
          existing.sourceType = bucket.sourceType
        }
      } else {
        byDomain.set(domain, {
          domain,
          citations,
          authority,
          sourceType: bucket.sourceType,
          sampleUrl,
        })
      }
    }
  }

  const ranked = Array.from(byDomain.values()).sort((a, b) => {
    const scoreA = a.citations * 10 + (a.authority ?? 0) + (a.sourceType === 'ai_source' ? 15 : 0)
    const scoreB = b.citations * 10 + (b.authority ?? 0) + (b.sourceType === 'ai_source' ? 15 : 0)
    return scoreB - scoreA || b.citations - a.citations || a.domain.localeCompare(b.domain)
  })

  return ranked.slice(0, opts.limit).map((item, idx) => {
    const angle = suggestAngleForDomain(item.domain, item.sourceType)
    const utmPreview = buildTrackedUrl(opts.siteUrl, {
      source: 'email_outreach',
      medium: 'outreach',
      campaign: opts.campaign,
      content: item.domain,
    })
    const suggestedContact =
      angle === 'directory'
        ? `submissions@${item.domain}`
        : angle === 'partnership'
          ? `partnerships@${item.domain}`
          : `editorial@${item.domain}`
    const rationale =
      item.sourceType === 'ai_source'
        ? `Cited ${item.citations}x in AI search answers; strong GEO citation leverage`
        : item.sourceType === 'third_party_source'
          ? `Top 3rd-party citation source (${item.citations} mentions) surfaced by OpenSEO`
          : `High-citation referring domain (${item.citations} citations${item.authority !== null ? `, DR ${item.authority}` : ''})`

    return {
      rank: idx + 1,
      domain: item.domain,
      citations: item.citations,
      authority: item.authority,
      source_type: item.sourceType,
      sample_url: item.sampleUrl,
      suggested_angle: angle,
      suggested_contact: suggestedContact,
      email_confidence: 'guessed',
      verified: false,
      utm_preview: utmPreview,
      rationale,
    }
  })
}

export function generateOutreachEmail(input: {
  projectId: string
  productName: string
  productUrl: string
  tagline: string
  to: string
  domain: string
  contact?: string
  angle: OutreachAngle
  campaign: string
}): { subject: string; body: string; tracked_url: string } {
  const greeting = input.contact?.trim() ? `Hi ${input.contact.trim()},` : `Hi ${input.domain || 'team'},`
  const trackedUrl = buildTrackedUrl(input.productUrl, {
    source: 'email_outreach',
    medium: 'outreach',
    campaign: input.campaign,
    content: input.domain || input.angle,
  })
  const domainLabel = input.domain || 'your site'

  switch (input.angle) {
    case 'directory':
      return {
        tracked_url: trackedUrl,
        subject: `Listing update / submission for ${input.productName} on ${domainLabel}`,
        body: [
          greeting,
          '',
          `We maintain ${input.productName} (${trackedUrl}) — ${input.tagline}.`,
          '',
          `Many readers discovering tools in this category use ${domainLabel}, and we'd love to make sure ${input.productName} has an accurate, up-to-date listing (free instant access, zero login required).`,
          '',
          `Happy to share concise product specs, screenshots, or a direct comparison table if helpful.`,
          '',
          `Best regards,`,
          `${input.productName} Team`,
        ].join('\n'),
      }
    case 'partnership':
      return {
        tracked_url: trackedUrl,
        subject: `Quick partnership idea: ${input.productName} × ${domainLabel}`,
        body: [
          greeting,
          '',
          `We've been following ${domainLabel}'s work and think our audiences overlap nicely.`,
          '',
          `We built ${input.productName} (${trackedUrl}) — ${input.tagline}. Would you be open to a lightweight collaboration (co-authored guide, free Pro access for your readers, or mutual resource mention)?`,
          '',
          `If this is relevant, I can send over a 3-bullet outline you can skim in 30 seconds.`,
          '',
          `Best,`,
          `${input.productName} Team`,
        ].join('\n'),
      }
    case 'backlink':
      return {
        tracked_url: trackedUrl,
        subject: `Resource suggestion for ${domainLabel}: ${input.productName}`,
        body: [
          greeting,
          '',
          `Came across your resource coverage on ${domainLabel} — really clear breakdown.`,
          '',
          `We recently shipped ${input.productName} (${trackedUrl}): ${input.tagline}. Since it runs directly in the browser with no signup wall, it might be a useful free reference link for readers on that page.`,
          '',
          `No pressure at all — happy to send any benchmark data or verify details if you decide to include it.`,
          '',
          `Cheers,`,
          `${input.productName} Team`,
        ].join('\n'),
      }
    case 'geo_citation':
    default:
      return {
        tracked_url: trackedUrl,
        subject: `Quick data / fact sheet for ${domainLabel}'s coverage (${input.productName})`,
        body: [
          greeting,
          '',
          `Noticed ${domainLabel} is one of the primary references surfaced in search and AI answers for this space.`,
          '',
          `We build ${input.productName} (${trackedUrl}) — ${input.tagline}. If you're updating your comparison or roundup soon, I'd be glad to share verified specs, pricing, and benchmark notes (plus complimentary full access for hands-on testing).`,
          '',
          `Worth sending over a short fact sheet?`,
          '',
          `Best,`,
          `${input.productName} Team`,
        ].join('\n'),
      }
  }
}

export function renderLifecycleEmailTemplate(input: {
  kind: LifecycleEmailKind
  projectId: string
  productName: string
  productUrl: string
  recipientName?: string
  campaign?: string
  trackedUrl?: string
}): LifecycleEmailTemplate {
  const greeting = input.recipientName?.trim() ? `Hi ${input.recipientName.trim()},` : 'Hi there,'
  const campaignSlug = slugifyCampaign(input.campaign ?? input.kind)
  const ctaUrl =
    input.trackedUrl ??
    buildTrackedUrl(input.productUrl, {
      source: 'email',
      medium: 'lifecycle',
      campaign: campaignSlug,
      content: input.projectId,
    })

  let subject: string
  let preheader: string
  let ctaLabel: string
  let paragraphs: string[]

  switch (input.kind) {
    case 'welcome':
      subject = `Welcome to ${input.productName} — get your first result in 60 seconds`
      preheader = `Your workspace is ready. Run your first workflow in one click.`
      ctaLabel = `Open ${input.productName}`
      paragraphs = [
        greeting,
        `Thanks for joining ${input.productName}. Everything is set up so you can go straight from input to actionable output with zero setup friction.`,
        `Start with one quick run here: ${ctaUrl}`,
        `Reply directly to this email anytime if you have questions or want a specific template added.`,
      ]
      break
    case 'activation_nudge':
      subject = `Quick tip to unlock your first ${input.productName} result`
      preheader = `Most users see value in under 2 minutes — here's the fastest path.`
      ctaLabel = `Try a 1-click sample`
      paragraphs = [
        greeting,
        `We noticed you signed up for ${input.productName} but haven't exported your first result yet.`,
        `Jump right in with a pre-filled example so you can test the full workflow in under 2 minutes: ${ctaUrl}`,
        `If anything got in your way, just hit reply and let us know — we read every message.`,
      ]
      break
    case 'export_delivery':
      subject = `Your ${input.productName} export is ready`
      preheader = `Download, share, or re-run your latest output anytime.`
      ctaLabel = `View & download export`
      paragraphs = [
        greeting,
        `Your latest ${input.productName} export is ready to review, print, or share with your team.`,
        `Access your workspace and export link here: ${ctaUrl}`,
        `Need higher limits or batch exports? You can revisit your saved runs anytime from the same link.`,
      ]
      break
    case 'winback':
      subject = `New upgrades in ${input.productName} since your last visit`
      preheader = `Faster workflow, cleaner exports, and new templates ready to try.`
      ctaLabel = `See what's new`
      paragraphs = [
        greeting,
        `It's been a little while since you last used ${input.productName}. We've shipped faster processing, cleaner exports, and new ready-to-use workflows based on user feedback.`,
        `Take a quick look whenever you need it next: ${ctaUrl}`,
        `As always, reply if there's a feature that would make ${input.productName} more useful for you.`,
      ]
      break
  }

  const textBody = [...paragraphs, '', `— The ${input.productName} Team`].join('\n\n')
  const escapeHtml = (s: string): string =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')

  const htmlParagraphs = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')
  const htmlBody = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;line-height:1.6;color:#111827;max-width:600px;margin:0 auto;">`,
    htmlParagraphs,
    `<p style="margin:24px 0;"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${escapeHtml(ctaLabel)}</a></p>`,
    `<p style="color:#6b7280;font-size:13px;">— The ${escapeHtml(input.productName)} Team</p>`,
    `</div>`,
  ].join('\n')

  return {
    kind: input.kind,
    project_id: input.projectId,
    product_name: input.productName,
    campaign: campaignSlug,
    subject,
    preheader,
    cta_label: ctaLabel,
    cta_url: ctaUrl,
    text_body: textBody,
    html_body: htmlBody,
  }
}

function escapeHtmlSimple(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildCampaignUnsubscribeUrl(baseUrl: string): string {
  try {
    return new URL('/api/email/unsubscribe', baseUrl).toString()
  } catch {
    const clean = baseUrl.replace(/\/+$/, '')
    return `${clean}/api/email/unsubscribe`
  }
}

function ensureTextUnsubscribeFooter(body: string, unsubscribeUrl: string): string {
  if (body.includes(unsubscribeUrl)) return body
  return `${body.trimEnd()}\n\n---\nUnsubscribe: ${unsubscribeUrl}`
}

function ensureHtmlUnsubscribeFooter(html: string, unsubscribeUrl: string): string {
  if (html.includes(unsubscribeUrl)) return html
  const footer = `<p style="margin-top:24px;padding-top:12px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;">Don't want these emails? <a href="${escapeHtmlSimple(unsubscribeUrl)}" style="color:#4b5563;text-decoration:underline;">Unsubscribe</a></p>`
  if (/<\/div>\s*$/i.test(html)) {
    return html.replace(/<\/div>\s*$/i, `${footer}\n</div>`)
  }
  return `${html}\n${footer}`
}

function renderPlainTextAsHtml(body: string, unsubscribeUrl: string): string {
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtmlSimple(p).replace(/\n/g, '<br />')}</p>`)
    .join('\n')
  const html = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;line-height:1.6;color:#111827;max-width:600px;margin:0 auto;">`,
    paragraphs,
    `</div>`,
  ].join('\n')
  return ensureHtmlUnsubscribeFooter(html, unsubscribeUrl)
}

function bodyHasCampaignAttribution(body: string, campaign: string): boolean {
  const escaped = campaign.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const campaignRe = new RegExp(`(?:[?&])utm_campaign=${escaped}(?=$|[&#\\s"'<>)\`])`)
  return /(?:[?&])utm_source=/.test(body) && campaignRe.test(body)
}

function parseCsvRow(line: string, delimiter = ','): string[] {
  const cols: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        current += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      cols.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cols.push(current.trim())
  return cols
}

const CSV_EMAIL_HEADER_RE = /^(?:e-?mail|email[_ ]?address|subscriber[_ ]?email|recipient|address)$/i

export function parseRecipientList(rawTo: string, cwd: string): string[] {
  if (typeof rawTo !== 'string' || /[\r\n\0]/.test(rawTo)) {
    throw new CliExecutionError({
      code: 'INVALID_RECIPIENT_EMAIL',
      category: 'args',
      reason: `Invalid recipient email address: "${String(rawTo ?? '').trim()}"`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const trimmed = rawTo.trim()
  if (!trimmed) return []

  let rawEmails: string[] = []
  if (trimmed.startsWith('@')) {
    const filePath = resolve(cwd, trimmed.slice(1).trim())
    if (!existsSync(filePath)) {
      throw new CliExecutionError({
        code: 'RECIPIENT_FILE_NOT_FOUND',
        category: 'args',
        reason: `Recipient file not found: ${filePath}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const content = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (content.startsWith('[') || content.startsWith('{')) {
      try {
        const parsed = JSON.parse(content) as unknown
        const arr = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).emails)
            ? ((parsed as Record<string, unknown>).emails as unknown[])
            : []
        for (const item of arr) {
          if (typeof item === 'string') rawEmails.push(item)
          else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).email === 'string') {
            rawEmails.push(String((item as Record<string, unknown>).email))
          }
        }
      } catch {
        rawEmails = content.split(/[\r\n,;]+/)
      }
    } else {
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'))

      if (lines.length > 0) {
        const firstLine = lines[0]!
        const delimiter = firstLine.includes('\t')
          ? '\t'
          : firstLine.includes(';') && !firstLine.includes(',')
            ? ';'
            : ','
        const headerCols = parseCsvRow(firstLine, delimiter)
        const emailColIdx = headerCols.findIndex((col) => CSV_EMAIL_HEADER_RE.test(col.trim()))
        if (emailColIdx >= 0) {
          for (const line of lines.slice(1)) {
            const cols = parseCsvRow(line, delimiter)
            const cell = (cols[emailColIdx] ?? '').trim()
            if (cell) rawEmails.push(cell)
          }
        } else {
          for (const line of lines) {
            for (const part of line.split(/[,;]+/)) {
              const cleaned = part.trim()
              if (cleaned) rawEmails.push(cleaned)
            }
          }
        }
      }
    }
  } else {
    rawEmails = trimmed.split(/[,;]+/)
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of rawEmails) {
    if (/[\r\n\0]/.test(item)) {
      throw new CliExecutionError({
        code: 'INVALID_RECIPIENT_EMAIL',
        category: 'args',
        reason: `Invalid recipient email address: "${item.trim()}"`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const email = item.trim().toLowerCase()
    if (!email) continue
    if (!isValidEmailAddress(item)) {
      throw new CliExecutionError({
        code: 'INVALID_RECIPIENT_EMAIL',
        category: 'args',
        reason: `Invalid recipient email address: "${item.trim()}"`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (!seen.has(email)) {
      seen.add(email)
      deduped.push(email)
    }
  }
  return deduped
}

async function resolveResendApiKey(
  ctx: CommandContext,
  env: ConsoleTargetEnv,
): Promise<string> {
  try {
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv: env,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (conn.baseUrl && conn.token) {
      const vault = await consoleFetchJson<{
        credentials?: Record<string, { env_vars?: Record<string, string>; payload?: { value?: string } }>
        env_vars?: Record<string, string>
      }>(conn, controlApiPath('/credentials/resolve'), {
        method: 'POST',
        body: { keys: ['resend_api_key'] },
        headers: { 'User-Agent': MAIL_USER_AGENT },
        timeoutMs: 10_000,
      })
      const key = (
        vault?.credentials?.resend_api_key?.env_vars?.RESEND_API_KEY ??
        vault?.credentials?.resend_api_key?.payload?.value ??
        vault?.env_vars?.RESEND_API_KEY ??
        ''
      ).trim()
      if (key) return key
    }
  } catch {
    // Fall back to env var if Console vault unavailable
  }

  const envKey = (process.env.RESEND_API_KEY ?? '').trim()
  if (envKey) return envKey

  throw new CliExecutionError({
    code: 'RESEND_API_KEY_MISSING',
    category: 'authorization',
    reason: 'Missing Resend API key (not found in Console Vault `resend_api_key` or RESEND_API_KEY env var).',
    exitCode: EXIT_CODES.AWAITING_AUTH,
  })
}

async function sendViaResend(input: {
  apiKey: string
  from: string
  to: string
  subject: string
  text: string
  html?: string
  headers?: Record<string, string>
  idempotencyKey?: string
}): Promise<{ id: string }> {
  const reqHeaders: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${input.apiKey}`,
    'User-Agent': MAIL_USER_AGENT,
  }
  if (input.idempotencyKey) {
    reqHeaders['Idempotency-Key'] = input.idempotencyKey
  }

  let res: Response
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        from: input.from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
        ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new CliExecutionError({
      code: isTimeout ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK_ERROR',
      category: 'remote',
      reason: `Resend API request failed: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  const raw = await res.text()
  let data: Record<string, unknown> = {}
  if (raw.trim()) {
    try {
      data = JSON.parse(raw) as Record<string, unknown>
    } catch {
      data = {}
    }
  }
  if (!res.ok) {
    throw new CliExecutionError({
      code: `RESEND_HTTP_${res.status}`,
      category: 'remote',
      reason: `Resend API error (HTTP ${res.status}): ${String(data.message ?? data.error ?? res.statusText)}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status === 429 || res.status >= 500,
    })
  }
  return { id: String(data.id ?? '') }
}

async function bestEffortLogDistribution(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  projectId: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv: env,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (!conn.baseUrl || !conn.token) {
      return { ok: false, reason: 'console_not_configured' }
    }
    await consoleFetchJson(conn, projectApiPath(projectId, env, '/distributions'), {
      method: 'POST',
      body: payload,
      headers: { 'User-Agent': MAIL_USER_AGENT },
      timeoutMs: 10_000,
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

async function bestEffortLogChange(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  projectId: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv: env,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (!conn.baseUrl || !conn.token) {
      return { ok: false, reason: 'console_not_configured' }
    }
    await consoleFetchJson(conn, projectApiPath(projectId, env, '/changes'), {
      method: 'POST',
      body: payload,
      headers: { 'User-Agent': MAIL_USER_AGENT },
      timeoutMs: 10_000,
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

function resolveProjectInfo(ctx: CommandContext, fallbackProjectId?: string): {
  projectId: string
  name: string
  baseUrl: string
  domain: string
  tagline: string
} {
  const explicitProject = (
    getStringFlag(ctx.flags, 'project') ??
    ctx.project ??
    fallbackProjectId ??
    ''
  ).trim()
  const explicitSiteUrl = (
    getStringFlag(ctx.flags, 'site-url') ??
    ''
  ).trim()
  const app = resolvePromoteAppContext({
    projectDir: getStringFlag(ctx.flags, 'dir') ?? ctx.cwd,
    appId: explicitProject || undefined,
    explicitUrl: explicitSiteUrl || undefined,
  })
  const projectId = explicitProject || app.app_id || 'app'
  const baseUrl = explicitSiteUrl || app.base_url || `https://${projectId}.com`
  const domain = normalizeDomain(baseUrl)
  return {
    projectId,
    name: app.name || projectId,
    baseUrl,
    domain,
    tagline: app.tagline || `Fast online workflow for ${app.name || projectId}`,
  }
}

const CANONICAL_EMAIL_SUBSCRIBERS_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS email_subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed', 'bounced')),
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  subscribed_at TEXT NOT NULL,
  unsubscribed_at TEXT,
  updated_at TEXT NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS email_sends (
  send_id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  sequence_step TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  sent_at TEXT NOT NULL,
  UNIQUE(subscriber_id, sequence_step)
);`,
  `CREATE INDEX IF NOT EXISTS idx_email_subscribers_status ON email_subscribers(status, subscribed_at);`,
  `CREATE INDEX IF NOT EXISTS idx_email_sends_step ON email_sends(sequence_step, status);`,
].join('\n\n')

export interface DetectedWranglerD1Config {
  dbName?: string
  configPath?: string
  hasEnvBlock?: boolean
}

function parseTomlD1DatabasesForEnv(
  raw: string,
  targetEnv?: string,
): { dbName?: string; hasEnvBlock: boolean } {
  const normalizedEnv = targetEnv && targetEnv !== 'local' ? targetEnv : undefined
  const envSectionRe = normalizedEnv
    ? new RegExp(`^\\[\\[?env\\.${normalizedEnv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.|\\])`, 'm')
    : null
  const hasEnvBlock = Boolean(envSectionRe && envSectionRe.test(raw))

  const extractDbFromBlock = (headerPattern: RegExp): string | undefined => {
    const lines = raw.split(/\r?\n/)
    let inTargetBlock = false
    let dbName: string | undefined
    let binding: string | undefined
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      if (trimmed.startsWith('[')) {
        if (inTargetBlock && (dbName || binding)) {
          return dbName ?? binding
        }
        inTargetBlock = headerPattern.test(trimmed)
        dbName = undefined
        binding = undefined
        continue
      }
      if (inTargetBlock) {
        const dbMatch = /^database_name\s*=\s*["']([^"']+)["']/.exec(trimmed)
        if (dbMatch?.[1]) dbName = dbMatch[1]
        const bindMatch = /^binding\s*=\s*["']([^"']+)["']/.exec(trimmed)
        if (bindMatch?.[1]) binding = bindMatch[1]
      }
    }
    if (inTargetBlock && (dbName || binding)) {
      return dbName ?? binding
    }
    return undefined
  }

  if (normalizedEnv) {
    const envEscaped = normalizedEnv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const envDb = extractDbFromBlock(new RegExp(`^\\[\\[env\\.${envEscaped}\\.d1_databases\\]\\]$`))
    if (envDb) {
      return { dbName: envDb, hasEnvBlock: true }
    }
  }
  const topDb = extractDbFromBlock(/^\[\[d1_databases\]\]$/)
  return { dbName: topDb, hasEnvBlock }
}

export function detectWranglerD1Database(
  projectDir: string,
  targetEnv?: string,
): DetectedWranglerD1Config {
  const cfg = resolveWranglerConfigPath(projectDir)
  if (!cfg) return {}
  try {
    const raw = readFileSync(cfg.absolute, 'utf8')
    if (cfg.absolute.endsWith('.toml')) {
      const { dbName, hasEnvBlock } = parseTomlD1DatabasesForEnv(raw, targetEnv)
      return { dbName, configPath: cfg.absolute, hasEnvBlock }
    }
    const parsed = parseJsonc(raw) as {
      d1_databases?: Array<{ database_name?: string; binding?: string }>
      env?: Record<
        string,
        {
          d1_databases?: Array<{ database_name?: string; binding?: string }>
        }
      >
    } | null
    const envKey = targetEnv && targetEnv !== 'local' ? targetEnv : undefined
    const envSection = envKey ? parsed?.env?.[envKey] : undefined
    const hasEnvBlock = Boolean(envSection && typeof envSection === 'object')
    const envFirst = envSection?.d1_databases?.[0]
    const topFirst = parsed?.d1_databases?.[0]
    const picked = envFirst ?? topFirst
    return {
      dbName: picked?.database_name ?? picked?.binding,
      configPath: cfg.absolute,
      hasEnvBlock,
    }
  } catch {
    return { configPath: cfg.absolute }
  }
}

/**
 * Robustly extracts the Wrangler D1 JSON output array from stdout even when
 * Wrangler emits `[wrangler] ...` banners or warning lines before/after the JSON.
 */
export function parseWranglerD1JsonOutput(
  stdout: string,
): Array<{ results?: Array<Record<string, unknown>>; success?: boolean }> | null {
  const trimmed = (stdout ?? '').trim()
  if (!trimmed) return null

  const isD1Array = (
    val: unknown,
  ): val is Array<{ results?: Array<Record<string, unknown>>; success?: boolean }> =>
    Array.isArray(val) &&
    val.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        ('results' in item || 'success' in item || 'meta' in item),
    )

  try {
    const direct = JSON.parse(trimmed)
    if (isD1Array(direct)) return direct
  } catch {
    // Scan for embedded JSON array below
  }

  // Scan candidate `[` positions from the end backwards to locate the last valid JSON array
  const openIndices: number[] = []
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '[') openIndices.push(i)
  }

  const lastClose = trimmed.lastIndexOf(']')
  if (lastClose < 0) return null

  let fallbackArray: Array<{ results?: Array<Record<string, unknown>>; success?: boolean }> | null =
    null
  for (let idx = openIndices.length - 1; idx >= 0; idx -= 1) {
    const start = openIndices[idx]!
    if (start > lastClose) continue
    const slice = trimmed.slice(start, lastClose + 1)
    try {
      const parsed = JSON.parse(slice)
      if (isD1Array(parsed)) return parsed
      if (Array.isArray(parsed) && fallbackArray === null) {
        fallbackArray = parsed as Array<{ results?: Array<Record<string, unknown>>; success?: boolean }>
      }
    } catch {
      // Keep scanning earlier `[`
    }
  }

  return fallbackArray
}

const CLOUDFLARE_D1_AUTH_ERROR_RE =
  /authentication\s+error|\[code:\s*(?:10000|7403|9109)\]|unauthorized\s+to\s+access|invalid\s+(?:access|api)\s+token|unable\s+to\s+authenticate|insufficient\s+permissions|CLOUDFLARE_API_TOKEN|failed\s+to\s+fetch\s+user\s+info|not\s+logged\s+in/i

// --- Command Specifications ---

const CONSOLE_FLAGS = {
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target AISaaS Console environment (default: production)',
  },
  url: { type: 'string', description: 'Optional AISaaS Console URL override' },
  token: { type: 'string', description: 'Optional AISaaS Console API token override' },
  'allow-insecure-http': {
    type: 'boolean',
    default: false,
    description: 'Allow non-HTTPS localhost Console URL in tests/local dev',
  },
}

const GROWTH_OUTREACH_TARGETS_SPEC: CommandSpec = {
  id: 'growth.outreach.targets',
  path: ['growth', 'outreach', 'targets'],
  summary:
    'Fetch live Console SEO/GEO citation sources (OpenSEO third_party_sources / ai_sources) and return ranked outreach targets with suggested angles and UTM previews',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      days: { type: 'integer', minimum: 1, maximum: 90, default: 30, description: 'SEO lookback window in days' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Max ranked outreach targets to return' },
      campaign: { type: 'string', default: 'geo-citation', description: 'UTM campaign slug for preview links' },
      'site-url': { type: 'string', description: 'Optional canonical site URL override for UTM previews' },
      ...CONSOLE_FLAGS,
    },
    required: ['project'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      total_found: { type: 'number' },
      targets: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Mining high-citation third-party & AI search domains for GEO/backlink outreach'],
  avoidWhen: [],
  examples: ['aisaaskit growth outreach targets --project my-app --env production --json'],
}

const GROWTH_OUTREACH_DRAFT_SPEC: CommandSpec = {
  id: 'growth.outreach.draft',
  path: ['growth', 'outreach', 'draft'],
  summary:
    'Generate a tailored high-signal outreach email (geo_citation, directory, partnership, or backlink) and optionally save it as a Gmail draft',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      to: { type: 'string', description: 'Recipient email address' },
      domain: { type: 'string', description: 'Target publication/directory domain (defaults to recipient email domain)' },
      contact: { type: 'string', description: 'Optional recipient first name or editorial team name' },
      angle: {
        type: 'string',
        enum: ['geo_citation', 'directory', 'partnership', 'backlink'],
        default: 'geo_citation',
        description: 'Outreach positioning angle',
      },
      campaign: { type: 'string', description: 'UTM campaign slug (default: outreach-<angle>)' },
      'site-url': { type: 'string', description: 'Optional canonical product URL override' },
      'create-gmail-draft': {
        type: 'boolean',
        default: false,
        description: 'Create a real Gmail draft via Console Vault OAuth',
      },
      ...CONSOLE_FLAGS,
    },
    required: ['to'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      to: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string' },
      gmail_draft_created: { type: 'boolean' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['mail.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Drafting personalized GEO citation, directory, or partnership outreach emails'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth outreach draft --project my-app --to editor@example.com --domain example.com --angle geo_citation --create-gmail-draft --json',
  ],
}

const GROWTH_OUTREACH_SEND_SPEC: CommandSpec = {
  id: 'growth.outreach.send',
  path: ['growth', 'outreach', 'send'],
  summary:
    'Send a tracked outreach email via Gmail with local ledger deduplication, daily send cap enforcement, and Console distribution attribution',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      to: { type: 'string', description: 'Recipient email address' },
      domain: { type: 'string', description: 'Target domain (defaults to recipient domain)' },
      contact: { type: 'string', description: 'Optional contact name for auto-generated copy' },
      angle: {
        type: 'string',
        enum: ['geo_citation', 'directory', 'partnership', 'backlink'],
        default: 'geo_citation',
        description: 'Outreach angle when auto-generating copy',
      },
      campaign: { type: 'string', description: 'Campaign slug used for dedup (project_id, to, campaign) and UTM tagging' },
      subject: { type: 'string', description: 'Optional custom email subject (auto-generated if omitted)' },
      body: { type: 'string', description: 'Optional custom email body (auto-generated if omitted)' },
      cc: { type: 'string', description: 'Optional CC email address' },
      'daily-cap': {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
        description: 'Max outbound outreach emails allowed per UTC day (default: 20)',
      },
      'site-url': { type: 'string', description: 'Optional canonical product URL override' },
      ledger: { type: 'string', description: 'Optional path override for .aisaas/outreach-ledger.json' },
      ...CONSOLE_FLAGS,
    },
    required: ['to'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      sent: { type: 'boolean' },
      entry: { type: 'object' },
      distribution_logged: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['mail.send', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Sending deduplicated, cap-governed outreach emails with Console distribution tracking'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth outreach send --project my-app --to editor@example.com --domain example.com --campaign q1-geo --env sandbox --dry-run --json',
  ],
}

const GROWTH_OUTREACH_STATUS_SPEC: CommandSpec = {
  id: 'growth.outreach.status',
  path: ['growth', 'outreach', 'status'],
  summary:
    'Summarize outreach ledger statuses and optionally sync Gmail threads (--sync-replies) to detect replied vs due_for_followup leads',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      all: { type: 'boolean', default: false, description: 'Include entries across all projects' },
      'sync-replies': {
        type: 'boolean',
        default: false,
        description: 'Inspect Gmail threads via Console Vault OAuth to update replied / awaiting_reply / due_for_followup',
      },
      'sync-console': {
        type: 'boolean',
        default: false,
        description: 'Merge remote Console D1 outreach entries when Console credentials are configured',
      },
      'followup-days': {
        type: 'integer',
        minimum: 1,
        maximum: 90,
        default: 4,
        description: 'Days without reply before marking due_for_followup (default: 4)',
      },
      ledger: { type: 'string', description: 'Optional path override for .aisaas/outreach-ledger.json' },
      ...CONSOLE_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'object' },
      entries: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['mail.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reviewing outreach pipeline health and syncing Gmail reply statuses'],
  avoidWhen: [],
  examples: ['aisaaskit growth outreach status --project my-app --sync-replies --followup-days 4 --json'],
}

const GROWTH_OUTREACH_FOLLOWUP_SPEC: CommandSpec = {
  id: 'growth.outreach.followup',
  path: ['growth', 'outreach', 'followup'],
  summary:
    'Preview or send polite in-thread follow-ups for due_for_followup outreach entries while respecting daily send caps',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      all: { type: 'boolean', default: false, description: 'Include due entries across all projects' },
      'followup-days': {
        type: 'integer',
        minimum: 1,
        maximum: 90,
        default: 4,
        description: 'Minimum days since last message before follow-up is due (default: 4)',
      },
      'max-followups': {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        default: 2,
        description: 'Maximum follow-ups per outreach thread (default: 2)',
      },
      'daily-cap': {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
        description: 'Max total outreach + follow-up emails per UTC day (default: 20)',
      },
      send: {
        type: 'boolean',
        default: false,
        description: 'Actually send in-thread follow-ups via Gmail (previews by default)',
      },
      ledger: { type: 'string', description: 'Optional path override for .aisaas/outreach-ledger.json' },
      ...CONSOLE_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      due_count: { type: 'number' },
      sent_count: { type: 'number' },
      items: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['mail.send'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Following up politely on unanswered outreach threads after --followup-days'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth outreach followup --project my-app --env sandbox --json',
    'aisaaskit growth outreach followup --project my-app --send --daily-cap 20 --env production --json',
  ],
}

const GROWTH_EMAIL_TEMPLATES_SPEC: CommandSpec = {
  id: 'growth.email.templates',
  path: ['growth', 'email', 'templates'],
  summary:
    'Render standardized lifecycle email templates (welcome, activation_nudge, export_delivery, winback) with UTM tracking links',
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['welcome', 'activation_nudge', 'export_delivery', 'winback'],
        description: 'Lifecycle template kind (omit to render all 4 templates)',
      },
      project: { type: 'string', description: 'Target project ID' },
      name: { type: 'string', description: 'Optional product display name or recipient name' },
      campaign: { type: 'string', description: 'Optional UTM campaign slug (defaults to template kind)' },
      url: { type: 'string', description: 'Canonical product URL for UTM CTA links' },
      'site-url': { type: 'string', description: 'Alias for --url' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      templates: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Generating UTM-tagged lifecycle email copy for onboarding, activation, export delivery, or winback'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth email templates --kind welcome --project my-app --name "My App" --url https://my-app.com --json',
  ],
}

const GROWTH_EMAIL_SUBSCRIBERS_SPEC: CommandSpec = {
  id: 'growth.email.subscribers',
  path: ['growth', 'email', 'subscribers'],
  summary:
    'Inspect email_subscribers D1 table stats/rows or output structured @aisaaskit/kit/email setup guidance if not yet provisioned',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      db: { type: 'string', description: 'Optional Cloudflare D1 database name or binding override' },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max subscriber rows to inspect' },
      status: { type: 'string', description: 'Optional status filter (e.g. active, unsubscribed)' },
      remote: { type: 'boolean', default: false, description: 'Query remote Cloudflare D1 instead of local state' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], default: 'production' },
      dir: { type: 'string', description: 'Optional project directory containing wrangler config' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      provisioned: { type: 'boolean' },
      table: { type: 'string' },
      total: { type: 'number' },
      rows: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: ['db.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing email_subscribers list size/rows or checking setup instructions for @aisaaskit/kit/email'],
  avoidWhen: [],
  examples: ['aisaaskit growth email subscribers --project my-app --json'],
}

const GROWTH_EMAIL_CAMPAIGN_SPEC: CommandSpec = {
  id: 'growth.email.campaign',
  path: ['growth', 'email', 'campaign'],
  summary:
    'Preview (--dry-run) or send a tracked lifecycle/newsletter email batch via Gmail or Resend with dedup, daily caps, UTM links, and Console attribution',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      kind: {
        type: 'string',
        enum: ['welcome', 'activation_nudge', 'export_delivery', 'winback', 'newsletter'],
        default: 'newsletter',
        description: 'Campaign email kind',
      },
      to: {
        type: 'string',
        description: 'Comma-separated recipient emails or @path/to/recipients.(txt|csv|json)',
      },
      subject: { type: 'string', description: 'Email subject (optional when --kind is a lifecycle template)' },
      body: { type: 'string', description: 'Email body (optional when --kind is a lifecycle template)' },
      provider: {
        type: 'string',
        enum: ['gmail', 'resend'],
        default: 'gmail',
        description: 'Outbound email transport provider',
      },
      from: { type: 'string', description: 'Sender email address (used when --provider resend)' },
      campaign: { type: 'string', description: 'UTM & dedup campaign slug (default: <kind>-<YYYY-MM-DD>)' },
      'site-url': { type: 'string', description: 'Canonical product URL for UTM links' },
      'daily-cap': {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
        description: 'Max emails allowed per UTC day (default: 20)',
      },
      ledger: { type: 'string', description: 'Optional path override for .aisaas/outreach-ledger.json' },
      ...CONSOLE_FLAGS,
    },
    required: ['to'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      sent_count: { type: 'number' },
      skipped_duplicate: { type: 'array' },
      skipped_daily_cap: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['mail.send', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Sending a deduplicated, cap-limited lifecycle or newsletter email batch with UTM attribution'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth email campaign --project my-app --kind welcome --to a@example.com,b@example.com --env sandbox --dry-run --json',
  ],
}

export function registerEmailGrowthCommands(registry: CommandRegistry): void {
  // 1. growth outreach targets
  registry.register(
    GROWTH_OUTREACH_TARGETS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const info = resolveProjectInfo(ctx)
      const days = parsePositiveInt(getStringFlag(ctx.flags, 'days'), 30, 1, 90)
      const limit = parsePositiveInt(getStringFlag(ctx.flags, 'limit'), 20, 1, 100)
      const campaign = slugifyCampaign(getStringFlag(ctx.flags, 'campaign') ?? 'geo-citation')

      const conn = resolveConsoleConnection({
        flags: ctx.flags,
        cwd: ctx.cwd,
        targetEnv: env,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })

      const seoData = await consoleFetchJson<Record<string, unknown>>(
        conn,
        projectApiPath(info.projectId, env, `/seo?days=${days}`),
        {
          method: 'GET',
          headers: { 'User-Agent': MAIL_USER_AGENT },
        },
      )

      const ownDomain =
        typeof seoData.domain === 'string' && seoData.domain.trim()
          ? seoData.domain.trim()
          : info.domain
      const siteUrl =
        getStringFlag(ctx.flags, 'site-url')?.trim() ||
        (ownDomain ? `https://${normalizeDomain(ownDomain)}` : info.baseUrl)

      const targets = extractOutreachTargetsFromSeoPayload(seoData ?? {}, {
        projectId: info.projectId,
        siteUrl,
        ownDomain,
        campaign,
        limit,
      })

      return okResult(GROWTH_OUTREACH_TARGETS_SPEC.id, {
        project_id: info.projectId,
        env,
        days,
        utm_campaign: campaign,
        total_found: targets.length,
        targets,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 2. growth outreach draft
  registry.register(
    GROWTH_OUTREACH_DRAFT_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const info = resolveProjectInfo(ctx)
      const rawTo = getStringFlag(ctx.flags, 'to')!
      if (!isValidEmailAddress(rawTo)) {
        throw new CliExecutionError({
          code: 'INVALID_RECIPIENT_EMAIL',
          category: 'args',
          reason: `Invalid recipient email address: "${rawTo.trim()}"`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const to = rawTo.trim()
      const domain = normalizeDomain(
        getStringFlag(ctx.flags, 'domain') ?? extractDomainFromEmail(to),
      )
      const contact = getStringFlag(ctx.flags, 'contact')?.trim() || undefined
      const angle = (getStringFlag(ctx.flags, 'angle') ?? 'geo_citation') as OutreachAngle
      const campaign = slugifyCampaign(
        getStringFlag(ctx.flags, 'campaign') ?? `outreach-${angle}`,
      )
      const createGmailDraft = getBooleanFlag(ctx.flags, 'create-gmail-draft')

      const generated = generateOutreachEmail({
        projectId: info.projectId,
        productName: info.name,
        productUrl: info.baseUrl,
        tagline: info.tagline,
        to,
        domain,
        contact,
        angle,
        campaign,
      })

      let gmailDraft: { draft_id: string; message_id: string; thread_id: string } | undefined
      if (createGmailDraft && !ctx.dryRun) {
        const accessToken = await resolveGmailToken({
          env,
          flags: ctx.flags,
          cwd: ctx.cwd,
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        })
        const created = await gmailCreateDraft(accessToken, {
          to,
          subject: generated.subject,
          body: generated.body,
        })
        gmailDraft = {
          draft_id: created.draft_id,
          message_id: created.message_id,
          thread_id: created.thread_id,
        }
      }

      return okResult(GROWTH_OUTREACH_DRAFT_SPEC.id, {
        project_id: info.projectId,
        to,
        domain,
        ...(contact ? { contact } : {}),
        angle,
        campaign,
        tracked_url: generated.tracked_url,
        subject: generated.subject,
        body: generated.body,
        dry_run: ctx.dryRun,
        gmail_draft_created: Boolean(gmailDraft),
        ...(gmailDraft ? { gmail_draft: gmailDraft } : {}),
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 3. growth outreach send
  registry.register(
    GROWTH_OUTREACH_SEND_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const info = resolveProjectInfo(ctx)
      const rawTo = getStringFlag(ctx.flags, 'to')!
      if (!isValidEmailAddress(rawTo)) {
        throw new CliExecutionError({
          code: 'INVALID_RECIPIENT_EMAIL',
          category: 'args',
          reason: `Invalid recipient email address: "${rawTo.trim()}"`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const to = rawTo.trim()

      const domain = normalizeDomain(
        getStringFlag(ctx.flags, 'domain') ?? extractDomainFromEmail(to),
      )
      const contact = getStringFlag(ctx.flags, 'contact')?.trim() || undefined
      const angle = (getStringFlag(ctx.flags, 'angle') ?? 'geo_citation') as OutreachAngle
      const campaign = slugifyCampaign(
        getStringFlag(ctx.flags, 'campaign') ?? `outreach-${angle}`,
      )
      const dailyCap = parsePositiveInt(getStringFlag(ctx.flags, 'daily-cap'), 20, 1, 500)
      const rawCc = getStringFlag(ctx.flags, 'cc')
      const cc = rawCc !== undefined && rawCc.length > 0 ? validateMailAddressHeader(rawCc, 'cc') : undefined

      const generated = generateOutreachEmail({
        projectId: info.projectId,
        productName: info.name,
        productUrl: info.baseUrl,
        tagline: info.tagline,
        to,
        domain,
        contact,
        angle,
        campaign,
      })
      const subject = getStringFlag(ctx.flags, 'subject')?.trim() || generated.subject
      const body = getStringFlag(ctx.flags, 'body') ?? generated.body

      const ledgerPath = resolveOutreachLedgerPath(ctx)
      const normalizedTo = to.toLowerCase()
      const normalizedProject = info.projectId.toLowerCase()
      const todayKey = utcDayKey()

      const precheckLedger = readOutreachLedger(ledgerPath)
      const duplicate = precheckLedger.entries.find(
        (e) =>
          e.project_id.toLowerCase() === normalizedProject &&
          e.to.toLowerCase() === normalizedTo &&
          e.campaign.toLowerCase() === campaign.toLowerCase(),
      )
      if (duplicate) {
        throw new CliExecutionError({
          code: 'OUTREACH_DUPLICATE',
          category: 'contract',
          reason: `Duplicate outreach blocked for (${info.projectId}, ${to}, ${campaign}); already sent at ${duplicate.sent_at} (id=${duplicate.id}).`,
          hint: 'Use a new --campaign slug or run `aisaaskit growth outreach followup` to follow up in-thread.',
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          data: { existing_entry: duplicate },
        })
      }

      const projectSentToday = countOutreachSendsToday(precheckLedger, todayKey)
      if (ctx.dryRun) {
        const lastGmailAcct = getGlobalLastGmailAccount()
        const precheckGlobalSent = lastGmailAcct
          ? getGlobalAccountDailyCount(`gmail:${lastGmailAcct}`, todayKey)
          : 0
        const drySentToday = Math.max(projectSentToday, precheckGlobalSent)
        if (drySentToday >= dailyCap) {
          throw new CliExecutionError({
            code: 'OUTREACH_DAILY_CAP_REACHED',
            category: 'gate',
            reason: `Daily outreach send cap reached (${drySentToday}/${dailyCap} sent on ${todayKey} UTC).`,
            hint: 'Wait until the next UTC day or explicitly raise --daily-cap.',
            exitCode: EXIT_CODES.GATE_FAILED,
            data: { sent_today: drySentToday, daily_cap: dailyCap, utc_date: todayKey },
          })
        }
        return okResult(GROWTH_OUTREACH_SEND_SPEC.id, {
          dry_run: true,
          sent: false,
          project_id: info.projectId,
          to,
          domain,
          campaign,
          angle,
          tracked_url: generated.tracked_url,
          subject,
          body,
          sent_today: drySentToday,
          daily_cap: dailyCap,
          remaining_today: Math.max(0, dailyCap - drySentToday),
          ledger_path: ledgerPath,
        })
      }

      if (projectSentToday >= dailyCap) {
        throw new CliExecutionError({
          code: 'OUTREACH_DAILY_CAP_REACHED',
          category: 'gate',
          reason: `Daily outreach send cap reached (${projectSentToday}/${dailyCap} sent on ${todayKey} UTC).`,
          hint: 'Wait until the next UTC day or explicitly raise --daily-cap.',
          exitCode: EXIT_CODES.GATE_FAILED,
          data: { sent_today: projectSentToday, daily_cap: dailyCap, utc_date: todayKey },
        })
      }

      const accessToken = await resolveGmailToken({
        env,
        flags: ctx.flags,
        cwd: ctx.cwd,
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })

      let senderEmail = 'default'
      try {
        const profile = await gmailGetProfile(accessToken)
        if (profile.email.trim()) senderEmail = profile.email.trim().toLowerCase()
      } catch {
        // Fallback to default account key when /profile is unavailable
      }
      const accountKey = `gmail:${senderEmail}`

      const sendOutcome = await withFileLock(ledgerPath, async () => {
        const ledger = readOutreachLedger(ledgerPath)
        const lockedDup = ledger.entries.find(
          (e) =>
            e.project_id.toLowerCase() === normalizedProject &&
            e.to.toLowerCase() === normalizedTo &&
            e.campaign.toLowerCase() === campaign.toLowerCase(),
        )
        if (lockedDup) {
          throw new CliExecutionError({
            code: 'OUTREACH_DUPLICATE',
            category: 'contract',
            reason: `Duplicate outreach blocked for (${info.projectId}, ${to}, ${campaign}); already sent at ${lockedDup.sent_at} (id=${lockedDup.id}).`,
            hint: 'Use a new --campaign slug or run `aisaaskit growth outreach followup` to follow up in-thread.',
            exitCode: EXIT_CODES.CONTRACT_CONFLICT,
            data: { existing_entry: lockedDup },
          })
        }

        const currentSentToday = Math.max(
          countOutreachSendsToday(ledger, todayKey),
          getGlobalAccountDailyCount(accountKey, todayKey),
        )
        if (currentSentToday >= dailyCap) {
          throw new CliExecutionError({
            code: 'OUTREACH_DAILY_CAP_REACHED',
            category: 'gate',
            reason: `Daily outreach send cap reached (${currentSentToday}/${dailyCap} sent on ${todayKey} UTC for ${senderEmail}).`,
            hint: 'Wait until the next UTC day or explicitly raise --daily-cap.',
            exitCode: EXIT_CODES.GATE_FAILED,
            data: {
              sent_today: currentSentToday,
              daily_cap: dailyCap,
              utc_date: todayKey,
              sender_account: senderEmail,
            },
          })
        }

        let sentMsg
        try {
          sentMsg = await gmailSendMessage(accessToken, { to, subject, body, cc })
        } catch (err) {
          if (isPostDispatchNetworkTimeout(err)) {
            const nowIso = new Date().toISOString()
            const reconcilingEntry: OutreachLedgerEntry = {
              id: `out_${randomUUID().slice(0, 12)}`,
              project_id: info.projectId,
              to,
              domain,
              campaign,
              angle,
              ...(contact ? { contact } : {}),
              subject,
              thread_id: null,
              message_id: null,
              status: 'reconciling',
              sent_at: nowIso,
              followups: 0,
            }
            ledger.entries.push(reconcilingEntry)
            writeOutreachLedger(ledgerPath, ledger)
            return {
              reconciling: true as const,
              entry: reconcilingEntry,
              originalError: err instanceof Error ? err.message : String(err),
            }
          }
          throw err
        }

        const nowIso = new Date().toISOString()

        const newEntry: OutreachLedgerEntry = {
          id: `out_${randomUUID().slice(0, 12)}`,
          project_id: info.projectId,
          to,
          domain,
          campaign,
          angle,
          ...(contact ? { contact } : {}),
          subject,
          thread_id: sentMsg.thread_id || null,
          message_id: sentMsg.message_id || null,
          status: 'sent',
          sent_at: nowIso,
          followups: 0,
        }
        ledger.entries.push(newEntry)
        writeOutreachLedger(ledgerPath, ledger)
        await recordGlobalAccountSend(accountKey, todayKey, {
          gmailAccount: senderEmail !== 'default' ? senderEmail : undefined,
        })
        return {
          reconciling: false as const,
          entry: newEntry,
          sent: sentMsg,
          effectiveSentToday: currentSentToday + 1,
        }
      })

      if (sendOutcome.reconciling) {
        const consoleSync = await syncOutreachEntryToConsole(
          ctx,
          env,
          info.projectId,
          sendOutcome.entry,
        )
        const reconcilingResult = errorResult(
          GROWTH_OUTREACH_SEND_SPEC.id,
          new CliExecutionError({
            code: RECONCILING_REQUIRED,
            category: 'remote',
            reason: `Outbound email send timed out after request dispatch for (${info.projectId}, ${to}, ${campaign}). Remote delivery state is unknown; recorded as status="reconciling" to prevent blind duplicate resend.`,
            hint: 'Inspect Gmail Sent folder or Console outreach entries to verify delivery before retrying.',
            exitCode: EXIT_CODES.TIMEOUT,
            retryable: false,
            data: {
              reconciling: true,
              sent: null,
              entry: sendOutcome.entry,
              ledger_path: ledgerPath,
              console_outreach_synced: consoleSync.synced,
            },
            details: {
              error_code: RECONCILING_REQUIRED,
              remote_applied: null,
              entry_id: sendOutcome.entry.id,
              original_error: sendOutcome.originalError,
            },
          }),
        )
        reconcilingResult.envelope.execution = {
          mode: 'apply',
          remote_applied: null,
        }
        return reconcilingResult
      }

      const { entry, sent, effectiveSentToday } = sendOutcome
      const [distRes, consoleSync] = await Promise.all([
        bestEffortLogDistribution(ctx, env, info.projectId, {
          kind: 'outreach',
          channel: 'gmail',
          title: `${domain || to} (${campaign})`,
          target_name: domain || to,
          status: 'submitted',
          utm_campaign: campaign,
          notes: `Outreach sent via CLI (${entry.id}) to ${to}; thread=${sent.thread_id}; subject=${subject}`,
        }),
        syncOutreachEntryToConsole(ctx, env, info.projectId, entry),
      ])

      return okResult(
        GROWTH_OUTREACH_SEND_SPEC.id,
        {
          sent: true,
          entry,
          sent_today: effectiveSentToday,
          daily_cap: dailyCap,
          ledger_path: ledgerPath,
          distribution_logged: distRes.ok,
          console_outreach_synced: consoleSync.synced,
        },
        {
          notices: !distRes.ok
            ? [`Console distribution attribution skipped: ${distRes.reason}`]
            : undefined,
        },
      )
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 4. growth outreach status
  registry.register(
    GROWTH_OUTREACH_STATUS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const showAll = getBooleanFlag(ctx.flags, 'all')
      const projectFilter = showAll
        ? undefined
        : (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim() || undefined
      const syncReplies = getBooleanFlag(ctx.flags, 'sync-replies')
      const syncConsole = getBooleanFlag(ctx.flags, 'sync-console')
      const followupDays = parsePositiveInt(getStringFlag(ctx.flags, 'followup-days'), 4, 1, 90)
      const ledgerPath = resolveOutreachLedgerPath(ctx)

      let syncedThreads = 0
      const notices: string[] = []
      const nowMs = Date.now()
      let matching: OutreachLedgerEntry[]

      if (syncReplies) {
        const accessToken = await resolveGmailToken({
          env,
          flags: ctx.flags,
          cwd: ctx.cwd,
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        })
        let ownEmail: string | undefined
        try {
          const prof = await gmailGetProfile(accessToken)
          if (prof.email.trim()) ownEmail = prof.email.trim().toLowerCase()
        } catch {
          // Best-effort sender identity for reply classification
        }

        matching = await withFileLock(ledgerPath, async () => {
          const ledger = readOutreachLedger(ledgerPath)
          const scoped = projectFilter
            ? ledger.entries.filter(
                (e) => e.project_id.toLowerCase() === projectFilter.toLowerCase(),
              )
            : ledger.entries

          let ledgerModified = false
          try {
            for (const entry of scoped) {
              if (!entry.thread_id) continue
              // Terminal `replied` status must NEVER regress if the message is later archived out of INBOX.
              if (entry.status === 'replied') continue

              let thread
              try {
                thread = await gmailGetThread(accessToken, entry.thread_id)
              } catch (err) {
                if (err instanceof CliExecutionError && err.code === 'GMAIL_HTTP_404') {
                  notices.push(
                    `Gmail thread ${entry.thread_id} for ${entry.to} was not found (404); skipped.`,
                  )
                  continue
                }
                throw err
              }

              syncedThreads += 1
              const classification = classifyThreadMessages(entry, thread, { ownEmail })

              if (classification.outcome === 'replied') {
                entry.status = 'replied'
                entry.last_reply_at = classification.eventDate || new Date(nowMs).toISOString()
                ledgerModified = true
              } else if (classification.outcome === 'bounced') {
                if (entry.status !== 'bounced') {
                  entry.status = 'bounced'
                  ledgerModified = true
                }
              } else if (classification.outcome === 'auto_reply') {
                if (entry.status !== 'auto_reply') {
                  entry.status = 'auto_reply'
                  ledgerModified = true
                }
              } else if (entry.status !== 'bounced' && entry.status !== 'auto_reply') {
                const refIso = entry.last_followup_at ?? entry.sent_at
                const nextStatus: OutreachEntryStatus =
                  daysSince(refIso, nowMs) >= followupDays ? 'due_for_followup' : 'awaiting_reply'
                if (entry.status !== nextStatus) {
                  entry.status = nextStatus
                  ledgerModified = true
                }
              }
            }
          } finally {
            if (ledgerModified) {
              writeOutreachLedger(ledgerPath, ledger)
            }
          }
          return scoped
        })
      } else {
        const ledger = readOutreachLedger(ledgerPath)
        matching = projectFilter
          ? ledger.entries.filter(
              (e) => e.project_id.toLowerCase() === projectFilter.toLowerCase(),
            )
          : ledger.entries
      }

      if (syncConsole && projectFilter) {
        const remote = await listOutreachEntriesFromConsole(ctx, env, projectFilter)
        if (remote.ok && remote.entries.length > 0) {
          const existingIds = new Set(matching.map((e) => e.id))
          for (const remoteEntry of remote.entries) {
            if (!existingIds.has(remoteEntry.id)) {
              matching.push(remoteEntry)
              existingIds.add(remoteEntry.id)
            }
          }
        } else if (!remote.ok && remote.reason) {
          notices.push(`Console outreach sync skipped (${remote.reason}); using local ledger.`)
        }
      }

      const computedEntries = matching.map((entry) => {
        const refIso = entry.last_followup_at ?? entry.sent_at
        const ageDays = Number(daysSince(refIso, nowMs).toFixed(2))
        const effectiveStatus: OutreachEntryStatus =
          entry.status === 'replied' ||
          entry.status === 'bounced' ||
          entry.status === 'auto_reply' ||
          entry.status === 'reconciling'
            ? entry.status
            : ageDays >= followupDays
              ? 'due_for_followup'
              : 'awaiting_reply'
        return {
          ...entry,
          status: effectiveStatus,
          age_days: ageDays,
        }
      })

      const summary = {
        total: computedEntries.length,
        replied: computedEntries.filter((e) => e.status === 'replied').length,
        awaiting_reply: computedEntries.filter((e) => e.status === 'awaiting_reply').length,
        due_for_followup: computedEntries.filter((e) => e.status === 'due_for_followup').length,
        bounced: computedEntries.filter((e) => e.status === 'bounced').length,
        auto_reply: computedEntries.filter((e) => e.status === 'auto_reply').length,
        reconciling: computedEntries.filter((e) => e.status === 'reconciling').length,
      }

      const res = okResult(
        GROWTH_OUTREACH_STATUS_SPEC.id,
        {
          project_id: projectFilter ?? 'all',
          synced_replies: syncReplies,
          synced_threads: syncedThreads,
          followup_days: followupDays,
          ledger_path: ledgerPath,
          summary,
          entries: computedEntries,
        },
        { notices: notices.length > 0 ? notices : undefined },
      )
      if (!syncReplies) {
        res.envelope.execution = { mode: 'read', remote_applied: false }
      }
      return res
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 5. growth outreach followup
  registry.register(
    GROWTH_OUTREACH_FOLLOWUP_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const showAll = getBooleanFlag(ctx.flags, 'all')
      const projectFilter = showAll
        ? undefined
        : (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim() || undefined
      const followupDays = parsePositiveInt(getStringFlag(ctx.flags, 'followup-days'), 4, 1, 90)
      const maxFollowups = parsePositiveInt(getStringFlag(ctx.flags, 'max-followups'), 2, 1, 10)
      const dailyCap = parsePositiveInt(getStringFlag(ctx.flags, 'daily-cap'), 20, 1, 500)
      const shouldSend = getBooleanFlag(ctx.flags, 'send') && !ctx.dryRun
      const ledgerPath = resolveOutreachLedgerPath(ctx)

      const nowMs = Date.now()
      const todayKey = utcDayKey(new Date(nowMs))
      const isTerminalStatus = (st: OutreachEntryStatus): boolean =>
        st === 'replied' || st === 'bounced' || st === 'auto_reply' || st === 'reconciling'

      const buildFollowupCopy = (entry: OutreachLedgerEntry) => {
        const subject = /^re:/i.test(entry.subject) ? entry.subject : `Re: ${entry.subject}`
        const greeting = entry.contact?.trim() ? `Hi ${entry.contact.trim()},` : 'Hi there,'
        const followupNum = entry.followups + 1
        const body = [
          greeting,
          '',
          followupNum === 1
            ? `Just gently bumping this in case it got buried in your inbox — happy to send a concise 3-bullet summary or direct access link if helpful.`
            : `Last quick follow-up on this — totally understand if now isn't the right time, and I won't clutter your inbox further.`,
          '',
          `Thanks either way!`,
        ].join('\n')
        return { subject, body, followupNum }
      }

      if (!shouldSend) {
        const ledger = readOutreachLedger(ledgerPath)
        const candidates = ledger.entries.filter((entry) => {
          if (projectFilter && entry.project_id.toLowerCase() !== projectFilter.toLowerCase()) {
            return false
          }
          if (isTerminalStatus(entry.status)) return false
          if (entry.followups >= maxFollowups) return false
          const refIso = entry.last_followup_at ?? entry.sent_at
          return daysSince(refIso, nowMs) >= followupDays
        })
        const lastGmailAcct = getGlobalLastGmailAccount()
        const sentToday = Math.max(
          countOutreachSendsToday(ledger, todayKey),
          lastGmailAcct ? getGlobalAccountDailyCount(`gmail:${lastGmailAcct}`, todayKey) : 0,
        )
        const items = candidates.map((entry) => {
          const { subject, body, followupNum } = buildFollowupCopy(entry)
          return {
            id: entry.id,
            project_id: entry.project_id,
            to: entry.to,
            thread_id: entry.thread_id,
            subject,
            body,
            followup_number: followupNum,
            sent: false,
          }
        })
        return okResult(GROWTH_OUTREACH_FOLLOWUP_SPEC.id, {
          mode: 'preview',
          dry_run: ctx.dryRun,
          project_id: projectFilter ?? 'all',
          followup_days: followupDays,
          due_count: candidates.length,
          sent_count: 0,
          skipped_daily_cap: 0,
          sent_today: sentToday,
          daily_cap: dailyCap,
          items,
        })
      }

      const preLedger = readOutreachLedger(ledgerPath)
      const hasAnyCandidates = preLedger.entries.some((entry) => {
        if (projectFilter && entry.project_id.toLowerCase() !== projectFilter.toLowerCase()) {
          return false
        }
        if (isTerminalStatus(entry.status)) return false
        if (entry.followups >= maxFollowups) return false
        const refIso = entry.last_followup_at ?? entry.sent_at
        return daysSince(refIso, nowMs) >= followupDays
      })

      let accessToken: string | undefined
      let ownEmail: string | undefined
      if (hasAnyCandidates) {
        accessToken = await resolveGmailToken({
          env,
          flags: ctx.flags,
          cwd: ctx.cwd,
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        })
        try {
          const prof = await gmailGetProfile(accessToken)
          if (prof.email.trim()) ownEmail = prof.email.trim().toLowerCase()
        } catch {
          // Best-effort profile lookup
        }
      }

      const senderAccount = ownEmail || 'default'
      const accountKey = `gmail:${senderAccount}`

      const resultPayload = await withFileLock(ledgerPath, async () => {
        const ledger = readOutreachLedger(ledgerPath)
        const candidates = ledger.entries.filter((entry) => {
          if (projectFilter && entry.project_id.toLowerCase() !== projectFilter.toLowerCase()) {
            return false
          }
          if (isTerminalStatus(entry.status)) return false
          if (entry.followups >= maxFollowups) return false
          const refIso = entry.last_followup_at ?? entry.sent_at
          return daysSince(refIso, nowMs) >= followupDays
        })

        let sentToday = Math.max(
          countOutreachSendsToday(ledger, todayKey),
          getGlobalAccountDailyCount(accountKey, todayKey),
        )

        const items: Array<Record<string, unknown>> = []
        const notices: string[] = []
        let sentCount = 0
        let skippedDailyCap = 0

        for (const entry of candidates) {
          const { subject, body, followupNum } = buildFollowupCopy(entry)

          // Mandatory pre-send thread sync so we never follow up on an already-replied/bounced/auto-replied thread
          if (entry.thread_id && accessToken) {
            let thread
            try {
              thread = await gmailGetThread(accessToken, entry.thread_id)
            } catch (err) {
              if (err instanceof CliExecutionError && err.code === 'GMAIL_HTTP_404') {
                notices.push(
                  `Gmail thread ${entry.thread_id} for ${entry.to} was not found (404); skipped follow-up.`,
                )
                items.push({
                  id: entry.id,
                  project_id: entry.project_id,
                  to: entry.to,
                  thread_id: entry.thread_id,
                  subject,
                  followup_number: followupNum,
                  sent: false,
                  skipped_reason: 'thread_not_found',
                })
                continue
              }
              throw err
            }

            const preSync = classifyThreadMessages(entry, thread, { ownEmail })
            if (preSync.outcome !== 'none') {
              entry.status = preSync.outcome
              if (preSync.outcome === 'replied') {
                entry.last_reply_at = preSync.eventDate || new Date().toISOString()
              }
              writeOutreachLedger(ledgerPath, ledger)
              items.push({
                id: entry.id,
                project_id: entry.project_id,
                to: entry.to,
                thread_id: entry.thread_id,
                subject,
                followup_number: followupNum,
                sent: false,
                skipped_reason:
                  preSync.outcome === 'replied' ? 'already_replied' : preSync.outcome,
              })
              continue
            }
          }

          if (sentToday >= dailyCap || !accessToken) {
            skippedDailyCap += 1
            items.push({
              id: entry.id,
              project_id: entry.project_id,
              to: entry.to,
              thread_id: entry.thread_id,
              subject,
              followup_number: followupNum,
              sent: false,
              skipped_reason: 'daily_cap_reached',
            })
            continue
          }

          let sent
          try {
            sent = await gmailSendMessage(accessToken, {
              to: entry.to,
              subject,
              body,
              replyTo: entry.message_id ?? undefined,
              threadId: entry.thread_id ?? undefined,
            })
          } catch (err) {
            if (isPostDispatchNetworkTimeout(err)) {
              entry.status = 'reconciling'
              writeOutreachLedger(ledgerPath, ledger)
              return {
                reconcilingEntry: { ...entry },
                reconcilingError: err instanceof Error ? err.message : String(err),
                data: {
                  mode: 'reconciling',
                  dry_run: ctx.dryRun,
                  project_id: projectFilter ?? 'all',
                  followup_days: followupDays,
                  due_count: candidates.length,
                  sent_count: sentCount,
                  skipped_daily_cap: skippedDailyCap,
                  sent_today: sentToday,
                  daily_cap: dailyCap,
                  items,
                },
                notices,
              }
            }
            throw err
          }
          const nowIso = new Date().toISOString()
          entry.followups += 1
          entry.last_followup_at = nowIso
          entry.status = 'awaiting_reply'
          if (sent.message_id) entry.message_id = sent.message_id
          if (sent.thread_id && !entry.thread_id) entry.thread_id = sent.thread_id
          writeOutreachLedger(ledgerPath, ledger)
          await recordGlobalAccountSend(accountKey, todayKey, {
            gmailAccount: ownEmail,
          })
          sentToday += 1
          sentCount += 1

          items.push({
            id: entry.id,
            project_id: entry.project_id,
            to: entry.to,
            thread_id: sent.thread_id || entry.thread_id,
            message_id: sent.message_id,
            subject,
            followup_number: entry.followups,
            sent: true,
          })
        }

        if (skippedDailyCap > 0) {
          notices.push(
            `Daily send cap (${dailyCap}) reached; skipped ${skippedDailyCap} due follow-up(s).`,
          )
        }

        return {
          reconcilingEntry: null as OutreachLedgerEntry | null,
          reconcilingError: null as string | null,
          data: {
            mode: 'sent',
            dry_run: ctx.dryRun,
            project_id: projectFilter ?? 'all',
            followup_days: followupDays,
            due_count: candidates.length,
            sent_count: sentCount,
            skipped_daily_cap: skippedDailyCap,
            sent_today: sentToday,
            daily_cap: dailyCap,
            items,
          },
          notices,
        }
      })

      if (resultPayload.reconcilingEntry) {
        const recEntry = resultPayload.reconcilingEntry
        await syncOutreachEntryToConsole(ctx, env, recEntry.project_id, recEntry)
        const reconcilingRes = errorResult(
          GROWTH_OUTREACH_FOLLOWUP_SPEC.id,
          new CliExecutionError({
            code: RECONCILING_REQUIRED,
            category: 'remote',
            reason: `Follow-up email send timed out after request dispatch for ${recEntry.to} (${recEntry.id}). Marked status="reconciling" to prevent blind duplicate resend.`,
            hint: 'Inspect Gmail Sent folder before retrying follow-ups for this thread.',
            exitCode: EXIT_CODES.TIMEOUT,
            retryable: false,
            data: {
              ...resultPayload.data,
              reconciling: true,
              reconciling_entry: recEntry,
            },
            details: {
              error_code: RECONCILING_REQUIRED,
              remote_applied: null,
              entry_id: recEntry.id,
              original_error: resultPayload.reconcilingError,
            },
          }),
          { notices: resultPayload.notices.length > 0 ? resultPayload.notices : undefined },
        )
        reconcilingRes.envelope.execution = {
          mode: 'apply',
          remote_applied: null,
        }
        return reconcilingRes
      }

      return okResult(GROWTH_OUTREACH_FOLLOWUP_SPEC.id, resultPayload.data, {
        notices: resultPayload.notices.length > 0 ? resultPayload.notices : undefined,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 6. growth email templates
  registry.register(
    GROWTH_EMAIL_TEMPLATES_SPEC,
    async (ctx) => {
      const explicitKind = getStringFlag(ctx.flags, 'kind')?.trim() as
        | LifecycleEmailKind
        | undefined
      const info = resolveProjectInfo(ctx)
      const explicitUrl = (
        getStringFlag(ctx.flags, 'url') ??
        getStringFlag(ctx.flags, 'site-url') ??
        ''
      ).trim()
      const productUrl = explicitUrl || info.baseUrl
      const explicitName = getStringFlag(ctx.flags, 'name')?.trim()
      const explicitCampaign = getStringFlag(ctx.flags, 'campaign')?.trim()
      const productName = explicitName || info.name

      const kinds: LifecycleEmailKind[] = explicitKind
        ? [explicitKind]
        : ['welcome', 'activation_nudge', 'export_delivery', 'winback']

      const templates = kinds.map((kind) =>
        renderLifecycleEmailTemplate({
          kind,
          projectId: info.projectId,
          productName,
          productUrl,
          ...(explicitCampaign ? { campaign: explicitCampaign } : {}),
        }),
      )

      return okResult(GROWTH_EMAIL_TEMPLATES_SPEC.id, {
        project_id: info.projectId,
        product_name: productName,
        product_url: productUrl,
        ...(explicitKind ? { template: templates[0] } : {}),
        templates,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 7. growth email subscribers
  registry.register(
    GROWTH_EMAIL_SUBSCRIBERS_SPEC,
    async (ctx) => {
      const info = resolveProjectInfo(ctx)
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const explicitDb = getStringFlag(ctx.flags, 'db')?.trim()
      const limit = parsePositiveInt(getStringFlag(ctx.flags, 'limit'), 50, 1, 200)
      const statusFilter = getStringFlag(ctx.flags, 'status')?.trim()
      const isRemote = getBooleanFlag(ctx.flags, 'remote')
      const targetEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production').trim().toLowerCase()
      const guideEnv = targetEnv === 'local' || targetEnv === 'sandbox' ? targetEnv : 'production'

      const detectedConfig = detectWranglerD1Database(projectDir, guideEnv)
      const detected: DetectedWranglerD1Config = explicitDb
        ? {
            dbName: explicitDb,
            configPath: detectedConfig.configPath,
            hasEnvBlock: detectedConfig.hasEnvBlock,
          }
        : detectedConfig

      const setupGuidance = {
        package: '@aisaaskit/kit/email',
        summary:
          'Provision the `email_subscribers` table and subscribe/unsubscribe handlers using `@aisaaskit/kit/email`.',
        migration_sql: CANONICAL_EMAIL_SUBSCRIBERS_SCHEMA_SQL,
        next_steps: [
          'Import `createEmailCaptureHandler` and `EMAIL_SUBSCRIBERS_SCHEMA_SQL` from `@aisaaskit/kit/email` in your Worker.',
          `Apply the \`email_subscribers\` D1 migration via \`aisaaskit project db migrate --env ${guideEnv}\`.`,
          `Re-run \`aisaaskit growth email subscribers --project <id> --db <d1_name> --env ${guideEnv}${guideEnv === 'local' ? '' : ' --remote'} --json\`.`,
        ],
      }

      if (!detected.dbName) {
        return okResult(GROWTH_EMAIL_SUBSCRIBERS_SPEC.id, {
          project_id: info.projectId,
          provisioned: false,
          table: 'email_subscribers',
          total: 0,
          by_status: {},
          rows: [],
          setup_guidance: setupGuidance,
        })
      }

      const safeStatus = statusFilter ? statusFilter.replace(/[^a-zA-Z0-9_-]/g, '') : ''
      const whereClause = safeStatus ? ` WHERE status = '${safeStatus}'` : ''

      const executeD1Sql = (sql: string) => {
        const args = [
          'd1',
          'execute',
          detected.dbName!,
          ...(isRemote ? ['--remote'] : ['--local']),
          ...(guideEnv !== 'local' && detected.hasEnvBlock ? ['--env', guideEnv] : []),
          '--json',
          '--command',
          sql,
        ]
        if (detected.configPath) {
          args.push('--config', detected.configPath)
        }
        return runWranglerWithAuthFallback(args, { cwd: projectDir, timeoutMs: 12_000 })
      }

      // Primary query matches canonical `@aisaaskit/kit/email` schema (`subscribed_at`, `updated_at`)
      const canonicalSql = `SELECT status, COUNT(*) AS cnt FROM email_subscribers GROUP BY status; SELECT id, email, status, source, subscribed_at, updated_at FROM email_subscribers${whereClause} ORDER BY subscribed_at DESC LIMIT ${limit};`
      let res = executeD1Sql(canonicalSql)
      let combinedOut = `${res.stdout ?? ''}\n${res.stderr ?? ''}`

      // Backward-compatible probe for legacy tables that used `created_at` instead of `subscribed_at`
      if (res.status !== 0 && /no such column:\s*subscribed_at/i.test(combinedOut)) {
        const legacySql = `SELECT status, COUNT(*) AS cnt FROM email_subscribers GROUP BY status; SELECT id, email, status, source, created_at, updated_at FROM email_subscribers${whereClause} ORDER BY created_at DESC LIMIT ${limit};`
        res = executeD1Sql(legacySql)
        combinedOut = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
      }

      if (isWranglerMissingResult(res)) {
        throw createWranglerNotInstalledError(projectDir, combinedOut)
      }

      if (/no such table:\s*email_subscribers/i.test(combinedOut)) {
        return okResult(
          GROWTH_EMAIL_SUBSCRIBERS_SPEC.id,
          {
            project_id: info.projectId,
            database: detected.dbName,
            provisioned: false,
            table: 'email_subscribers',
            total: 0,
            by_status: {},
            rows: [],
            setup_guidance: setupGuidance,
          },
          {
            notices: [
              'Table `email_subscribers` is not provisioned yet in the target D1 database; see setup_guidance for `@aisaaskit/kit/email`.',
            ],
          },
        )
      }

      if (res.status !== 0 || res.error) {
        const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code
        const isTimeout = errCode === 'ETIMEDOUT' || /timed?\s*out/i.test(combinedOut)
        if (isTimeout) {
          throw new CliExecutionError({
            code: 'WRANGLER_D1_TIMEOUT',
            category: 'remote',
            reason: `Wrangler D1 query timed out for database "${detected.dbName}".`,
            exitCode: EXIT_CODES.TIMEOUT,
            retryable: true,
          })
        }
        if (CLOUDFLARE_D1_AUTH_ERROR_RE.test(combinedOut)) {
          throw new CliExecutionError({
            code: 'WRANGLER_AUTH_FAILED',
            category: 'authorization',
            reason: `Cloudflare Wrangler authentication failed while querying D1 "${detected.dbName}": ${combinedOut.trim().slice(-400)}`,
            hint: 'Run `wrangler login` or configure a valid CLOUDFLARE_API_TOKEN with D1 read permissions.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
          })
        }
        throw new CliExecutionError({
          code: 'WRANGLER_D1_QUERY_FAILED',
          category: 'remote',
          reason: `Wrangler D1 query failed for "${detected.dbName}" (exit ${res.status ?? 'unknown'}): ${combinedOut.trim().slice(-400)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      const parsed = parseWranglerD1JsonOutput(res.stdout ?? '')
      if (!parsed) {
        throw new CliExecutionError({
          code: 'WRANGLER_D1_PARSE_FAILED',
          category: 'remote',
          reason: `Unable to parse JSON output from Wrangler D1 execute for "${detected.dbName}".`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      const byStatus: Record<string, number> = {}
      let total = 0
      const statRows = parsed[0]?.results ?? []
      for (const r of statRows) {
        const st = String(r.status ?? 'unknown')
        const cnt = Number(r.cnt ?? 0) || 0
        byStatus[st] = cnt
        total += cnt
      }
      const rows = parsed[1]?.results ?? []

      return okResult(GROWTH_EMAIL_SUBSCRIBERS_SPEC.id, {
        project_id: info.projectId,
        database: detected.dbName,
        provisioned: true,
        table: 'email_subscribers',
        total,
        by_status: byStatus,
        rows,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 8. growth email campaign
  registry.register(
    GROWTH_EMAIL_CAMPAIGN_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const info = resolveProjectInfo(ctx)
      const kind = (getStringFlag(ctx.flags, 'kind') ?? 'newsletter') as CampaignEmailKind
      const provider = (getStringFlag(ctx.flags, 'provider') ?? 'gmail') as 'gmail' | 'resend'
      const dailyCap = parsePositiveInt(getStringFlag(ctx.flags, 'daily-cap'), 20, 1, 500)
      const todayKey = utcDayKey()
      const campaign = slugifyCampaign(
        getStringFlag(ctx.flags, 'campaign') ?? `${kind}-${todayKey}`,
      )

      const recipients = parseRecipientList(getStringFlag(ctx.flags, 'to')!, ctx.cwd)
      if (recipients.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_RECIPIENTS',
          category: 'args',
          reason: 'No valid recipient email addresses provided via --to.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const rawFrom = getStringFlag(ctx.flags, 'from')
      const fromAddress =
        rawFrom !== undefined
          ? validateMailAddressHeader(rawFrom, 'from')
          : `hello@${info.domain || 'aisaaskit.app'}`

      const utmUrl = buildTrackedUrl(info.baseUrl, {
        source: 'email',
        medium: kind === 'newsletter' ? 'newsletter' : 'lifecycle',
        campaign,
        content: info.projectId,
      })
      const unsubscribeUrl = buildCampaignUnsubscribeUrl(info.baseUrl)
      const complianceHeaders: Record<string, string> = {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      }

      let subject = getStringFlag(ctx.flags, 'subject')?.trim() ?? ''
      let body = getStringFlag(ctx.flags, 'body') ?? ''
      let htmlBody: string | undefined

      if (kind !== 'newsletter') {
        const tpl = renderLifecycleEmailTemplate({
          kind,
          projectId: info.projectId,
          productName: info.name,
          productUrl: info.baseUrl,
          campaign,
          trackedUrl: utmUrl,
        })
        if (!subject) subject = tpl.subject
        if (!body) {
          body = tpl.text_body
          htmlBody = provider === 'resend' ? tpl.html_body : undefined
        }
      }

      if (!subject || !body) {
        throw new CliExecutionError({
          code: 'MISSING_EMAIL_CONTENT',
          category: 'args',
          reason: 'Newsletter campaigns require both --subject and --body (or choose a lifecycle --kind).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (!bodyHasCampaignAttribution(body, campaign)) {
        body = `${body.trim()}\n\n${utmUrl}`
      }
      body = ensureTextUnsubscribeFooter(body, unsubscribeUrl)
      if (htmlBody !== undefined) {
        htmlBody = ensureHtmlUnsubscribeFooter(htmlBody, unsubscribeUrl)
      } else if (provider === 'resend') {
        htmlBody = renderPlainTextAsHtml(body, unsubscribeUrl)
      }

      const ledgerPath = resolveOutreachLedgerPath(ctx)
      const resendAccountKey = `resend:${extractBareEmailAddress(fromAddress) || fromAddress.toLowerCase()}`

      if (ctx.dryRun) {
        const ledger = readOutreachLedger(ledgerPath)
        const lastGmailAcct = provider === 'gmail' ? getGlobalLastGmailAccount() : undefined
        const globalSent =
          provider === 'gmail'
            ? lastGmailAcct
              ? getGlobalAccountDailyCount(`gmail:${lastGmailAcct}`, todayKey)
              : 0
            : getGlobalAccountDailyCount(resendAccountKey, todayKey)
        const sentToday = Math.max(countCampaignSendsToday(ledger, todayKey, provider), globalSent)

        const skippedDuplicate: string[] = []
        const skippedDailyCap: string[] = []
        const toSend: string[] = []
        for (const email of recipients) {
          const alreadySent = ledger.campaign_sends.some(
            (s) =>
              s.project_id.toLowerCase() === info.projectId.toLowerCase() &&
              s.to.toLowerCase() === email &&
              s.campaign.toLowerCase() === campaign.toLowerCase(),
          )
          if (alreadySent) {
            skippedDuplicate.push(email)
            continue
          }
          if (sentToday + toSend.length >= dailyCap) {
            skippedDailyCap.push(email)
            continue
          }
          toSend.push(email)
        }

        return okResult(GROWTH_EMAIL_CAMPAIGN_SPEC.id, {
          dry_run: true,
          provider,
          project_id: info.projectId,
          kind,
          campaign,
          subject,
          body,
          html_body: htmlBody ?? null,
          body_preview: body.slice(0, 300),
          utm_url: utmUrl,
          unsubscribe_url: unsubscribeUrl,
          headers: complianceHeaders,
          recipients_total: recipients.length,
          recipients_to_send: toSend,
          sent_count: 0,
          skipped_duplicate: skippedDuplicate,
          skipped_daily_cap: skippedDailyCap,
          sent_today: sentToday,
          daily_cap: dailyCap,
          remaining_today: Math.max(0, dailyCap - sentToday),
        })
      }

      const preLedger = readOutreachLedger(ledgerPath)
      const hasPotentialRecipients = recipients.some(
        (email) =>
          !preLedger.campaign_sends.some(
            (s) =>
              s.project_id.toLowerCase() === info.projectId.toLowerCase() &&
              s.to.toLowerCase() === email &&
              s.campaign.toLowerCase() === campaign.toLowerCase(),
          ),
      )

      let gmailAccessToken: string | undefined
      let gmailSenderEmail: string | undefined
      let resendApiKey: string | undefined

      if (hasPotentialRecipients) {
        if (provider === 'gmail') {
          gmailAccessToken = await resolveGmailToken({
            env,
            flags: ctx.flags,
            cwd: ctx.cwd,
            allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
          })
          try {
            const prof = await gmailGetProfile(gmailAccessToken)
            if (prof.email.trim()) gmailSenderEmail = prof.email.trim().toLowerCase()
          } catch {
            // Best-effort profile lookup
          }
        } else {
          resendApiKey = await resolveResendApiKey(ctx, env)
        }
      }

      const accountKey =
        provider === 'gmail' ? `gmail:${gmailSenderEmail || 'default'}` : resendAccountKey

      const batchOutcome = await withFileLock(ledgerPath, async () => {
        const ledger = readOutreachLedger(ledgerPath)
        let sentToday = Math.max(
          countCampaignSendsToday(ledger, todayKey, provider),
          getGlobalAccountDailyCount(accountKey, todayKey),
        )

        const skippedDuplicate: string[] = []
        const skippedDailyCap: string[] = []
        const toSend: string[] = []

        for (const email of recipients) {
          const alreadySent = ledger.campaign_sends.some(
            (s) =>
              s.project_id.toLowerCase() === info.projectId.toLowerCase() &&
              s.to.toLowerCase() === email &&
              s.campaign.toLowerCase() === campaign.toLowerCase(),
          )
          if (alreadySent) {
            skippedDuplicate.push(email)
            continue
          }
          if (sentToday + toSend.length >= dailyCap) {
            skippedDailyCap.push(email)
            continue
          }
          toSend.push(email)
        }

        const delivered: Array<{ to: string; message_id: string }> = []
        const failedRecipients: Array<{
          to: string
          code: string
          reason: string
          reconciling?: boolean
        }> = []

        for (const email of toSend) {
          try {
            let messageId = ''
            if (provider === 'gmail') {
              const res = await gmailSendMessage(gmailAccessToken!, {
                to: email,
                subject,
                body,
                headers: complianceHeaders,
              })
              messageId = res.message_id
            } else {
              const res = await sendViaResend({
                apiKey: resendApiKey!,
                from: fromAddress,
                to: email,
                subject,
                text: body,
                html: htmlBody,
                headers: complianceHeaders,
                idempotencyKey: `campaign:${info.projectId}:${campaign}:${email}`,
              })
              messageId = res.id
            }

            const nowIso = new Date().toISOString()
            ledger.campaign_sends.push({
              id: `cmp_${randomUUID().slice(0, 12)}`,
              project_id: info.projectId,
              kind,
              campaign,
              to: email,
              provider,
              message_id: messageId || null,
              sent_at: nowIso,
            })
            writeOutreachLedger(ledgerPath, ledger)
            await recordGlobalAccountSend(accountKey, todayKey, {
              gmailAccount: provider === 'gmail' ? gmailSenderEmail : undefined,
            })
            delivered.push({ to: email, message_id: messageId })
            sentToday += 1
          } catch (err) {
            const timedOutAfterDispatch = isPostDispatchNetworkTimeout(err)
            failedRecipients.push({
              to: email,
              code: timedOutAfterDispatch
                ? RECONCILING_REQUIRED
                : err instanceof CliExecutionError
                  ? err.code
                  : 'EMAIL_SEND_FAILED',
              reason: err instanceof Error ? err.message : String(err),
              ...(timedOutAfterDispatch ? { reconciling: true } : {}),
            })
          }
        }

        return {
          delivered,
          failedRecipients,
          skippedDuplicate,
          skippedDailyCap,
          sentToday,
        }
      })

      let distributionLogged = false
      let changeLogged = false
      const notices: string[] = []
      if (batchOutcome.delivered.length > 0) {
        const deployedAt = new Date().toISOString()
        const changeIdempotencyKey = `chg-email-${createHash('sha256')
          .update(`${info.projectId}:${env}:${campaign}:${provider}:${todayKey}`)
          .digest('hex')
          .slice(0, 16)}`
        const changeTitle = `Email campaign "${campaign}" (${kind})`
        const changeSummary = `Email campaign "${campaign}" (${kind}) sent to ${batchOutcome.delivered.length} recipient(s) via ${provider}`

        const [distRes, changeRes] = await Promise.all([
          bestEffortLogDistribution(ctx, env, info.projectId, {
            kind: 'newsletter',
            channel: 'newsletter',
            title: `${kind}: ${subject}`.slice(0, 120),
            target_name: `${provider}:${campaign}`,
            status: 'live',
            utm_campaign: campaign,
            notes: `Sent ${batchOutcome.delivered.length} ${kind} email(s) via ${provider} (skipped_dup=${batchOutcome.skippedDuplicate.length}, skipped_cap=${batchOutcome.skippedDailyCap.length}, failed=${batchOutcome.failedRecipients.length})`,
          }),
          bestEffortLogChange(ctx, env, info.projectId, {
            app_id: info.projectId,
            project_id: info.projectId,
            env,
            idempotency_key: changeIdempotencyKey,
            title: changeTitle,
            summary: changeSummary,
            hypothesis: `Sending ${kind} email campaign "${campaign}" via ${provider} drives returning sessions and activation.`,
            metric: kind === 'activation_nudge' ? 'activation_rate' : 'returning_sessions',
            expected_metric: kind === 'activation_nudge' ? 'activation_rate' : 'returning_sessions',
            direction: 'up',
            deployed_at: deployedAt,
            change_type: 'email_campaign',
            metadata: {
              kind,
              campaign,
              provider,
              sent_count: batchOutcome.delivered.length,
              failed_count: batchOutcome.failedRecipients.length,
              utm_url: utmUrl,
            },
          }),
        ])
        distributionLogged = distRes.ok
        changeLogged = changeRes.ok
        if (!distRes.ok) {
          notices.push(`Console distribution attribution failed: ${distRes.reason}`)
        }
        if (!changeRes.ok) {
          notices.push(`Console change attribution failed: ${changeRes.reason}`)
        }
      }

      const responseData = {
        dry_run: false,
        provider,
        project_id: info.projectId,
        kind,
        campaign,
        subject,
        utm_url: utmUrl,
        unsubscribe_url: unsubscribeUrl,
        recipients_total: recipients.length,
        sent_count: batchOutcome.delivered.length,
        delivered: batchOutcome.delivered,
        failed_count: batchOutcome.failedRecipients.length,
        failed_recipients: batchOutcome.failedRecipients,
        skipped_duplicate: batchOutcome.skippedDuplicate,
        skipped_daily_cap: batchOutcome.skippedDailyCap,
        sent_today: batchOutcome.sentToday,
        daily_cap: dailyCap,
        remaining_today: Math.max(0, dailyCap - batchOutcome.sentToday),
        attribution: {
          distribution_logged: distributionLogged,
          change_logged: changeLogged,
        },
      }

      if (batchOutcome.failedRecipients.length > 0) {
        const hasReconcilingTimeout = batchOutcome.failedRecipients.some((f) => f.reconciling)
        const errRes = errorResult(
          GROWTH_EMAIL_CAMPAIGN_SPEC.id,
          new CliExecutionError({
            code: hasReconcilingTimeout
              ? RECONCILING_REQUIRED
              : batchOutcome.delivered.length > 0
                ? 'CAMPAIGN_PARTIAL_FAILURE'
                : 'CAMPAIGN_SEND_FAILED',
            category: 'remote',
            reason: hasReconcilingTimeout
              ? `Email campaign "${campaign}" hit a post-dispatch network timeout (${batchOutcome.failedRecipients.filter((f) => f.reconciling).length} recipient(s) require reconciliation before retrying).`
              : `Email campaign "${campaign}" failed for ${batchOutcome.failedRecipients.length} of ${batchOutcome.delivered.length + batchOutcome.failedRecipients.length} recipient(s) (${batchOutcome.delivered.length} delivered).`,
            exitCode: hasReconcilingTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
            retryable: !hasReconcilingTimeout,
            data: responseData,
            ...(hasReconcilingTimeout
              ? { details: { error_code: RECONCILING_REQUIRED, remote_applied: null } }
              : {}),
          }),
          { notices: notices.length > 0 ? notices : undefined },
        )
        if (hasReconcilingTimeout) {
          errRes.envelope.execution = {
            mode: 'apply',
            remote_applied: null,
          }
        }
        return errRes
      }

      return okResult(GROWTH_EMAIL_CAMPAIGN_SPEC.id, responseData, {
        notices: notices.length > 0 ? notices : undefined,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )
}
