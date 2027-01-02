# aisaaskit

**The Stack-Agnostic AI SaaS Operating Kit** — plus a **$5/mo Cloudflare Workers** official starter — for auditing, verifying, monetizing, deploying, and operating AI SaaS apps & HTML5 game portals.

- **Instant 10-Second Web Audit**: [https://aisaaskit.app/audit](https://aisaaskit.app/audit)
- **Pricing & Optional Console Cloud**: [https://aisaaskit.app/pricing](https://aisaaskit.app/pricing)
- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs) · **GitHub**: [github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

---

## Try It in 10 Seconds (Zero Install)

Audit any live site for technical SEO, zero-JS SSR readiness, JSON-LD parity, and AI citation (GEO) hygiene — **0 credits, no login**:

```bash
npx aisaaskit project qa seo --url https://your-site.com
```

Or run it in your browser at **[aisaaskit.app/audit](https://aisaaskit.app/audit)**.

---

## Two Ways to Start

### 1. Adopt Into Any Existing Stack (Next.js / Vercel / Cloudflare / Astro)

```bash
npx aisaaskit project adopt --dir .
npx aisaaskit project verify --json
npx aisaaskit skill install --global --agent all
```

### 2. Scaffold a `$5/mo` Cloudflare Workers Starter (New App)

```bash
npm create aisaaskit@latest my-app
cd my-app && pnpm install && pnpm run dev
```

Or install globally:

```bash
npm i -g aisaaskit
aisaaskit project init my-app --template tool-first
```

---

## MIT Open Core (`$0` Forever) vs. Optional Console Cloud

| Tier / Mode | Price | Included |
| --- | --- | --- |
| **MIT Open Core** | **`$0` Forever** | All 15 MIT packages, 2 starter templates, 14 AI agent skills, local `qa seo`/`project verify`/`project adopt`, and **`@aisaaskit/plugin-patrol`** Open-Source BYO Runner (`0 cr`) |
| **Hobby** | `$0` | Console onboarding & local CLI sync |
| **Pro Indie** | **`$29/mo`** | `250 cr/mo` included + BYO GSC/Bing `seo/collectors` & `seo/verify` (`0 cr`) |
| **Studio Fleet** | **`$99/mo`** | `1,200 cr/mo` included + multi-site fleet economics, Wiki Eval & team RBAC |
| **Enterprise** | **Contact Sales** | Custom deployment, SLA & dedicated support (`support@aisaaskit.app`) |
| **Top-Up Packs** | **`$10 / 250 cr`** | Never expire; **FIFO** deduction (monthly credits spend first & expire on renewal) |

## Platform-Managed (Credits) vs. BYO (`0 cr`)

All metered commands support `--dry-run` for zero-credit cost & balance previews:

| Command / Capability | BYO (`0 cr`) | Platform-Managed (Credits) |
| --- | --- | --- |
| `growth seo-verify` (`seo/verify`) & `growth sync run` (`seo/collectors`) | **`0 cr`** (BYO GSC/Bing, included in Pro) | — |
| `discover keywords` | **`0 cr`** (BYOK OpenSEO MCP) | **`1 cr / batch <= 25 keywords`** (`--managed`) |
| `growth geo sweep` | — *(Platform-Managed only; `--dry-run` is `0 cr` preview)* | Perplexity **`1 cr`**, ChatGPT / Gemini / Claude **`2 cr`** each (**`7 cr`** full 4-engine / prompt) |
| `growth geo-evolve` | **`0 cr`** (`--dry-run`) | **`1 cr / run`** |
| `discover wiki eval run` | **`0 cr`** (deterministic) | **`2 cr`** (`--dispatch-judge`) |
| `@aisaaskit/plugin-patrol` | **`0 cr`** (Open-Source BYO Runner) | Optional Console orchestration |

## License

MIT
