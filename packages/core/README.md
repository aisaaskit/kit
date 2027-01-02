# @aisaaskit/core

Zero-Node, Edge-safe core primitives for AISaaS Kit — typed `aisaas.config.ts` validation with plaintext-secret leakage guards, typed server action contracts, AppGraph DAG verification, deterministic SHA-256/canonical JSON hashing, and first-party tracking schemas.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/core zod
# or
npm install @aisaaskit/core zod
```

## Quickstart

```ts
import { z } from 'zod'
import { defineAction, defineConfig, defineTracking } from '@aisaaskit/core'

export const siteConfig = defineConfig({
  project_id: 'wcag-auditor',
  name: 'WCAG Auditor',
  layout: 'tool-first',
  billing_provider: 'paddle',
  domains: { production: 'wcagauditor.example.com' },
})

export const tracking = defineTracking({
  events: {
    audit_completed: { source: 'both', properties: z.object({ url: z.string().url(), score: z.number() }) },
  },
})

export const runAuditAction = defineAction({
  id: 'audit.run',
  input: z.object({ url: z.string().url() }),
  output: z.object({ score: z.number() }),
  handler: async ({ input, done }) => done({ score: input.url.startsWith('https://') ? 98 : 70 }),
})
```

## Key Exports

- `defineConfig`, `getEnvConfig`, `assertNoPlaintextSecrets` — Typed site configuration with automatic API-key/secret leak rejection
- `defineAction`, `isActionTerminalResult` — Typed action contracts with explicit terminal `done()` / `undone()` semantics
- `defineTracking`, `compileTrackingArtifacts`, `FirstPartyEventSchema` — Schema-validated client & server first-party event definitions
- `buildAppGraph`, `queryAppGraph`, `diffAppGraphs` — Static capability and route dependency graph analysis
- `AisaasError`, `isAisaasError`, `sha256Hex`, `canonicalJson` — Deterministic Edge-safe errors and canonical hashing

## License

MIT
