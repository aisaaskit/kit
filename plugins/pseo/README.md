# @aisaaskit/plugin-pseo

Declarative Programmatic SEO & GEO manifest validator, static artifact generator (Sitemap XML, `llms.txt`, JSON-LD FAQPage/SoftwareApplication parity, Astro/MDX pages), and CLI plugin for AISaaS Kit.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/plugin-pseo @aisaaskit/kit @aisaaskit/core
# or
npm install @aisaaskit/plugin-pseo @aisaaskit/kit @aisaaskit/core
```

## Quickstart

```ts
import {
  generatePseoArtifacts,
  validatePseoManifest,
  type PseoManifest,
} from '@aisaaskit/plugin-pseo'

const manifest: PseoManifest = {
  site: {
    name: 'HSCodeKit',
    baseUrl: 'https://hscodekit.example.com',
    defaultOgImage: 'https://hscodekit.example.com/og.png',
  },
  pages: [
    {
      slug: '/hs-code/lithium-batteries',
      kind: 'guide',
      title: 'HS Code 8507.60 — Lithium-Ion Batteries Classification Guide',
      description: 'Complete tariff classification, duty notes, and shipping rules for HS 8507.60.',
      sections: [{ heading: 'Tariff Breakdown', body: 'Detailed classification criteria and exceptions...' }],
      faqs: [{ question: 'What is the HS code for lithium-ion packs?', answer: 'Subheading 8507.60 applies globally.' }],
    },
  ],
}

const report = validatePseoManifest(manifest, { minWordsPerPage: 10 })
const artifacts = generatePseoArtifacts(manifest)
```

## Key Exports

- `validatePseoManifest`, `countContentWords`, `inferPageKind` — Thin-content, duplicate-title/description, canonical URL, and visible-FAQ vs. JSON-LD parity checks
- `generatePseoArtifacts` — Emits deterministic `sitemap.xml`, `llms.txt`, JSON-LD structured data, and Astro/MDX page bundles
- `executePseoPluginCommand` (`plugin.json` / `commands.json`) — CLI plugin entrypoint for `aisaaskit` programmatic SEO workflows

## License

MIT
