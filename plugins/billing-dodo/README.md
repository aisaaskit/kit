# @aisaaskit/plugin-billing-dodo

Dodo Payments Merchant-of-Record billing driver for AISaaS Kit — Standard Webhooks HMAC-SHA256 verification, `CanonicalBillingEvent` normalization for `BillingWebhookProcessor`, and Edge-safe Checkout Sessions API.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/plugin-billing-dodo @aisaaskit/kit @aisaaskit/core
# or
npm install @aisaaskit/plugin-billing-dodo @aisaaskit/kit @aisaaskit/core
```

## Quickstart

```ts
import { BillingWebhookProcessor } from '@aisaaskit/kit/billing'
import {
  createDodoCheckoutSession,
  verifyAndNormalizeDodoWebhook,
} from '@aisaaskit/plugin-billing-dodo'

const processor = new BillingWebhookProcessor()

export async function startCheckout(apiKey: string) {
  return createDodoCheckoutSession({
    apiKey,
    environment: 'live_mode',
    productCart: [{ product_id: 'pdt_pro_monthly', quantity: 1 }],
    customer: { email: 'founder@example.com' },
    returnUrl: 'https://app.example.com/billing/success',
  })
}

export async function handleDodoWebhook(req: Request, webhookSecret: string) {
  const rawBody = await req.text()
  const event = await verifyAndNormalizeDodoWebhook({
    rawBody,
    headers: req.headers,
    webhookSecret,
    projectId: 'my-saas',
    env: 'production',
  })
  return processor.processEvent(event, async (evt) => ({ status: evt.event_type }))
}
```

## Key Exports

- `createDodoCheckoutSession`, `DODO_LIVE_API_BASE_URL`, `DODO_TEST_API_BASE_URL`, `DODO_CHECKOUT_CSP` — Edge-safe Dodo Checkout Sessions client and strict CSP policy
- `verifyDodoWebhookSignature`, `signDodoWebhookPayload`, `timingSafeEqual` — Web Crypto Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`) HMAC-SHA256 verification
- `verifyAndNormalizeDodoWebhook`, `normalizeDodoWebhookEvent` — Normalizes Dodo Payments lifecycle events into `@aisaaskit/kit` `CanonicalBillingEvent` format

## License

MIT
