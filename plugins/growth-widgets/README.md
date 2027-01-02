# @aisaaskit/plugin-growth-widgets

Viral growth widgets plugin for AISaaS Kit — ranked waitlist queue with referral boosts, two-sided referral credit rewards (with anti-self-referral guards), feedback intake with Console ticket forwarding, and XSS-safe zero-dependency embeddable widgets.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/plugin-growth-widgets @aisaaskit/kit @aisaaskit/core
# or
npm install @aisaaskit/plugin-growth-widgets @aisaaskit/kit @aisaaskit/core
```

## Quickstart

```ts
import { createCloudflareD1Adapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger, createSqlCreditsLedgerStore } from '@aisaaskit/kit/credits'
import {
  SqlGrowthWidgetsStore,
  createGrowthWidgetsHandler,
  renderBuiltWithBadgeHtml,
} from '@aisaaskit/plugin-growth-widgets'

export async function createGrowthRoutes(d1: D1Database) {
  const db = createCloudflareD1Adapter(d1)
  const store = new SqlGrowthWidgetsStore(db)
  const creditsLedger = createCreditsLedger(createSqlCreditsLedgerStore(db))
  await Promise.all([store.init(), creditsLedger.init()])

  return createGrowthWidgetsHandler({
    store,
    creditsLedger,
    basePath: '/api/growth',
    referrerCredits: 50,
    refereeCredits: 25,
    referralPositionBoost: 3,
  })
}

export const footerBadgeHtml = renderBuiltWithBadgeHtml({ brandName: 'AISaaS Kit', theme: 'dark' })
```

## Key Exports

- `SqlGrowthWidgetsStore`, `InMemoryGrowthWidgetsStore`, `buildGrowthWidgetsSchemaStatements` — Portable SQLite/D1, PostgreSQL, and MySQL waitlist, referral, and feedback persistence
- `createGrowthWidgetsHandler`, `registerGrowthWidgetsRoutes`, `createGrowthWidgetsHonoAdapter` — Drop-in Fetch and Hono route handlers (`/waitlist`, `/referrals/claim`, `/feedback`)
- `renderBuiltWithBadgeHtml`, `renderWaitlistWidgetScript`, `renderFeedbackWidgetScript` (`@aisaaskit/plugin-growth-widgets/widgets`) — Zero-dependency, CSP-nonce-ready embeddable HTML/JS widgets

## License

MIT
