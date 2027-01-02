# create-aisaaskit

Scaffold a **$5/mo Cloudflare Workers** AI SaaS app or HTML5 game portal — powered by **AISaaS Kit**, the stack-agnostic AI SaaS Operating Kit.

- **Try in 10 Seconds (Zero Install)**: `npx aisaaskit project qa seo --url https://your-site.com` · [https://aisaaskit.app/audit](https://aisaaskit.app/audit)
- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs) · **Pricing**: [https://aisaaskit.app/pricing](https://aisaaskit.app/pricing)

---

## Quickstart

### New App (`$5/mo` Cloudflare Workers Official Starter)

React 19 + Hono + Cloudflare Workers + D1 with SSR SEO/GEO, Auth, Billing (Paddle/Stripe/Polar/Creem), FIFO Credits Ledger, and 1P Telemetry:

```bash
npm create aisaaskit@latest my-app
cd my-app
pnpm install
pnpm run dev
```

Options:

```bash
npm create aisaaskit@latest my-app -- --template tool-first --minimal
npm create aisaaskit@latest my-portal -- --template game-portal
```

### Existing App (Next.js / Vercel / Cloudflare / Any Stack)

Already have a repo? Adopt AISaaS Kit without changing frameworks:

```bash
npx aisaaskit project adopt --dir .
npx aisaaskit project verify --json
```

---

## MIT Open Core (`$0` Forever) vs. Optional Console Cloud

- **MIT Open Core (`$0` Forever)**: All 15 MIT packages, starter templates, 14 AI coding-agent skills, local `qa seo` / `project verify` / `project adopt`, and `@aisaaskit/plugin-patrol` (Open-Source BYO Runner, `0 cr`).
- **Optional Console Cloud** ([aisaaskit.app/pricing](https://aisaaskit.app/pricing)):
  - **Pro Indie (`$29/mo`, `250 cr/mo`)** · **Studio Fleet (`$99/mo`, `1,200 cr/mo`)** · **Enterprise (`Contact Sales`)**
  - **Top-Up Packs**: `$10 / 250 cr` (never expire; FIFO deduction — monthly credits spend first & expire on renewal)
  - **Platform-Managed vs. BYO**: `seo/collectors` & `seo/verify` **`0 cr`** (BYO GSC/Bing, included in Pro) · Perplexity **`1 cr`** / ChatGPT, Gemini, Claude **`2 cr`** each (`7 cr` 4-engine sweep) · Managed keyword metrics **`1 cr / batch <= 25 keywords`** · `geo-evolve` **`1 cr`** · Wiki Eval Judge **`2 cr`** (deterministic **`0 cr`**).

## License

MIT
