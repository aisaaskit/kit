# @aisaaskit/kit

Edge-first, stack-agnostic full-stack runtime SDK for AI SaaS apps (Cloudflare Workers, Next.js, Astro, Node.js) — auth, multi-MoR billing (Paddle/Stripe/Polar/Creem), FIFO credits ledger, SQLite/D1/PostgreSQL/MySQL adapters, Drizzle/Prisma bridges, AI routing, SSRF guards, lifecycle emails, and SEO/GEO helpers.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/kit @aisaaskit/core zod
# or
npm install @aisaaskit/kit @aisaaskit/core zod
```

## Quickstart (FIFO Credits Ledger + Portable SQL Adapter)

```ts
import { createCloudflareD1Adapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger, createSqlCreditsLedgerStore } from '@aisaaskit/kit/credits'

export async function runMeteredFeature(d1: D1Database, accountId: string, operationId: string) {
  const db = createCloudflareD1Adapter(d1) // Also supports createPostgresAdapter / createMysqlAdapter
  const ledger = createCreditsLedger(createSqlCreditsLedgerStore(db))
  await ledger.init()

  await ledger.reserve({ operationId, accountId, feature: 'ai_audit', amount: 10 })
  try {
    const output = { score: 96 }
    await ledger.commit(operationId, { actualAmount: 8, modelId: 'gemini-2.5-flash' })
    return output
  } catch (err) {
    await ledger.release(operationId, 'upstream_error')
    throw err
  }
}
```

## Key Subpath Exports

- `@aisaaskit/kit/commerce` & `@aisaaskit/kit/billing` — Unified auth + Paddle/Stripe/Polar/Creem checkout & atomic `BillingWebhookProcessor`
- `@aisaaskit/kit/credits` & `@aisaaskit/kit/entitlements` — FIFO expiring/top-up credits ledger, time-boxed passes, and dual-bucket rate limiting
- `@aisaaskit/kit/adapters` & `@aisaaskit/kit/orm` — Portable D1, Node SQLite, PostgreSQL, MySQL, KV, Redis, Drizzle, and Prisma adapters
- `@aisaaskit/kit/tracking` & `@aisaaskit/kit/browser` — First-party event collector with 5-layer QA/bot isolation
- `@aisaaskit/kit/email` & `@aisaaskit/kit/api-keys` — RFC 8058 lifecycle emails (Resend/Postmark/SES/CF) and hashed customer API keys
- `@aisaaskit/kit/next` & `@aisaaskit/kit/astro` — Next.js App Router/Middleware and Astro SSR SEO/experiment adapters
- `@aisaaskit/kit/ai`, `@aisaaskit/kit/ssrf`, `@aisaaskit/kit/seo`, `@aisaaskit/kit/storage` — Multi-provider AI router, SSRF-safe fetch, S3/R2 storage, and zero-CLS SEO helpers

## License

MIT
