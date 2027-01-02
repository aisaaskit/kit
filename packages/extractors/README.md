# @aisaaskit/extractors

Edge-compatible content, web, transcript, social comment, DNS-over-HTTPS, local PDF statement, and technical SEO/GEO + WCAG site-audit extractors for AISaaS Kit.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/extractors zod
# or
npm install @aisaaskit/extractors zod
```

## Quickstart (Technical SEO/GEO + WCAG HTML Audit)

```ts
import {
  assertSafePublicUrl,
  auditRawSchemaAndGeo,
  evaluateWcagContrast,
  extractHtmlPage,
} from '@aisaaskit/extractors'

export async function auditLandingPage(rawUrl: string, html: string) {
  const safeUrl = assertSafePublicUrl(rawUrl)
  const page = extractHtmlPage(html, safeUrl.toString())
  const schemaGeo = auditRawSchemaAndGeo({ url: safeUrl.toString(), html })
  const ctaContrast = evaluateWcagContrast('#ffffff', '#0f172a')

  return { title: page.title, jsonLdValid: schemaGeo.jsonLd.valid, ctaContrast }
}
```

## Key Subpath Exports

- `@aisaaskit/extractors/site-audit` — `auditRawSchemaAndGeo`, `validateJsonLdBlocks`, `validateLlmsTxt`, `auditRobotsTxt`, `validateSitemapXml`, `evaluateWcagHtml`, `evaluateWcagContrast`
- `@aisaaskit/extractors/web` — `assertSafePublicUrl` (SSRF guard) and `extractHtmlPage` metadata/prose extractor
- `@aisaaskit/extractors/video`, `@aisaaskit/extractors/transcript`, `@aisaaskit/extractors/comments` — Video metadata, WebVTT/SRT transcript cleaning, and social comment CSV/JSON/Markdown exporters
- `@aisaaskit/extractors/dns-doh` — Edge DNS-over-HTTPS resolver helpers (SPF/DMARC/TXT/CAA/MX inspection)
- `@aisaaskit/extractors/pdf-local` — Deterministic statement line grouping, transaction extraction, and cent-exact balance reconciliation

## License

MIT
