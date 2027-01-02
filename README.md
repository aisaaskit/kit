# AISaaS Kit (`v0.8.7`)

**The Stack-Agnostic AI SaaS Operating Kit** — plus a **$5/mo Cloudflare Workers** official starter — for auditing, verifying, monetizing, deploying, and operating AI SaaS apps & HTML5 game portals.

- **Try in 10 Seconds (Zero Install)**: [https://aisaaskit.app/audit](https://aisaaskit.app/audit)
- **Pricing & Optional Console Cloud**: [https://aisaaskit.app/pricing](https://aisaaskit.app/pricing)
- **Documentation**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **License**: [MIT](./LICENSE) · Node.js `>= 20.0.0` (CLI) · Cloudflare Workers / WinterCG Edge (runtime SDKs)

---

## Try It in 10 Seconds (Zero Install)

Audit any live site for technical SEO, zero-JS SSR readiness, JSON-LD parity, and AI citation (GEO) hygiene right now — **0 credits, no login, no global install**:

```bash
npx aisaaskit project qa seo --url https://your-site.com
```

Prefer a browser? Run the instant web audit at **[aisaaskit.app/audit](https://aisaaskit.app/audit)**.

---

## Two Ways to Use AISaaS Kit

### 1. Stack-Agnostic AI SaaS Operating Kit (Bring Any Existing App)
Already running **Next.js, Vercel, Astro, Remix, or Cloudflare**? Adopt AISaaS Kit in one command without rewriting your stack — unlock AppGraph impact diffing, static + live SEO/GEO audits, billing/paywall QA, and 14 deterministic AI coding-agent skills:

```bash
npx aisaaskit project adopt
npx aisaaskit project verify --json
npx aisaaskit skill install --global --agent all
```

### 2. `$5/mo` Cloudflare Workers Official Default Starter (New Apps)
Starting from scratch? Scaffold a production-ready **React 19 + Hono + Cloudflare Workers + D1** SaaS app (or HTML5 game portal) that runs comfortably on Cloudflare's `$5/mo` Workers Paid plan with built-in Auth, Billing (Paddle/Stripe/Polar/Creem), FIFO Credits Ledger, SSR SEO/GEO, and 1P Telemetry:

```bash
npm create aisaaskit@latest my-app
cd my-app
pnpm install
pnpm run dev
```

---

## MIT Open Core (`$0` Forever) vs. Optional Console Cloud

All **15 packages**, both starter templates, all **14 AI agent skills**, and the local patrol runner are **MIT open source (`$0` forever)**. Optional **[AISaaS Console Cloud](https://aisaaskit.app/pricing)** adds hosted fleet telemetry, automated daily digests, encrypted credential vaults, and metered multi-engine GEO/keyword proxies.

| Capability / Tier | MIT Open Core (`$0` Forever) | Optional Console Cloud ([aisaaskit.app/pricing](https://aisaaskit.app/pricing)) |
| --- | --- | --- |
| **15 SDK/CLI/Agent/Plugin Packages + Templates + 14 Skills** | Included (MIT, unlimited self-host) | Included |
| **`project adopt`, `project verify`, `qa seo`, `qa billing`** | Unlimited local runs (`0 cr`) | Syncs reports, AppGraph diffs & change logs |
| **`@aisaaskit/plugin-patrol` Autonomous Runner** | **Open-Source BYO Runner (`0 cr`)** — run on your own machine/CI | Fleet ticket queue, shared locks & multi-repo orchestration |
| **Hobby (`$0`)** | — | Free workspace onboarding & local CLI sync |
| **Pro Indie (`$29/mo`)** | — | `250 cr/mo` included + BYO GSC/Bing collectors & verify (`0 cr`) |
| **Studio Fleet (`$99/mo`)** | — | `1,200 cr/mo` included + multi-site fleet economics, Wiki Eval & team RBAC |
| **Enterprise** | — | **Contact Sales** (`support@aisaaskit.app`) |
| **Top-Up Credit Packs** | — | **`$10 / 250 cr`** (never expire; **FIFO** deduction — monthly credits spend first & expire on renewal, top-up packs never expire) |

---

## Transparent Billing: Platform-Managed (Credits) vs. BYO (`0 cr`)

Every metered CLI command supports `--dry-run` for a **zero-credit pre-flight estimate** showing per-engine costs and your current wallet balance before spending a single credit.

| Workflow / Command | BYO / Local (`0 cr`) | Platform-Managed (Console Credits) |
| --- | --- | --- |
| **`growth seo-verify` (`seo/verify`) & `growth sync run` (`seo/collectors`)** | **`0 cr`** (BYO GSC & Bing credentials, included in Pro) | — |
| **`discover keywords`** | **`0 cr`** (BYOK OpenSEO MCP, up to 700 kw/call) | **`1 cr / batch <= 25 keywords`** (`--managed`) |
| **`growth geo sweep`** | — *(Platform-Managed only; `--dry-run` is `0 cr` preview)* | Perplexity **`1 cr`** · ChatGPT **`2 cr`** · Gemini (`google_aio`) **`2 cr`** · Claude **`2 cr`** (**`7 cr`** full 4-engine / prompt) |
| **`growth geo-evolve`** | **`0 cr`** (`--dry-run`) | **`1 cr / run`** |
| **`discover wiki eval run`** | **`0 cr`** (deterministic retrieval eval) | **`2 cr / run`** (`--dispatch-judge` Wiki Eval Judge) |
| **`@aisaaskit/plugin-patrol`** | **`0 cr`** (Open-Source BYO Runner) | Optional Console ticket queue & lock coordination |

Preview exact costs anytime with zero charges:

```bash
npx aisaaskit growth geo sweep --project my-app --engines perplexity,chatgpt,gemini,claude --dry-run --json
npx aisaaskit discover keywords --queries "csv validator,json formatter" --managed --dry-run --json
npx aisaaskit discover wiki eval run --split all --dispatch-judge --dry-run --json
```

---

## Packages (15 MIT Packages · `v0.8.7`)

AISaaS Kit follows a strict **4-Tier Architecture** keeping Edge/browser runtime packages completely free of `node:*` builtins and platform CLI coupling:

| Package | Path | Tier | Description |
| --- | --- | --- | --- |
| `@aisaaskit/core` | `packages/core` | Tier 1 | Edge-safe core primitives: `defineConfig`, plaintext-secret guards, `defineAction`, AppGraph DAG diffing, and `defineTracking` schemas |
| `@aisaaskit/contracts` | `packages/contracts` | Tier 2 | Typed platform contracts: CLI envelopes, exit codes `0..9`, Dashboard API paths, LoopLog schemas, A4 guardrails, and dual-line version policy |
| `@aisaaskit/kit` | `packages/kit` | Tier 2 | Full-stack Edge runtime SDK: auth, billing (Paddle/Stripe/Polar/Creem), FIFO credits ledger, AI metering, anti-abuse shield, lifecycle email, zero-CLS flags, API keys, Drizzle/Prisma/Next/Astro adapters, SSRF guards, and SEO/GEO |
| `@aisaaskit/game-sdk` | `packages/game-sdk` | Tier 2 | Zero-Node browser & Edge SDK for HTML5 game portals: typed iframe `postMessage` bridge, kids-safe ad hygiene guards, and daily challenges |
| `@aisaaskit/extractors` | `packages/extractors` | Tier 2 | Edge-compatible web, video, transcript, comment, DNS-over-HTTPS, local PDF, and technical SEO site-audit extractors |
| `@aisaaskit/agent` | `packages/agent` | Tier 3 | AI agent runtime: tool execution loops, MCP client/server, D1/R2 virtual workspace FS, eval harness, and HTTP/Cloudflare/E2B sandbox adapters |
| `@aisaaskit/cli` | `packages/cli` | Tier 3 | Core CLI engine powering `project`, `discover`, `growth`, `game`, `ml`, `ops`, `skill`, and `plugin` workflows |
| `@aisaaskit/sandbox-runner` | `services/sandbox-runner` | Tier 3 | Zero-dependency HTTP & SSE sandbox runner with fail-closed Linux `bubblewrap` (`bwrap`) namespace isolation |
| `@aisaaskit/plugin-patrol` | `plugins/patrol` | Tier 3 | Open-source BYO autonomous L1–L4 closed-loop patrol orchestrator, `patrol init` wizard, Host-2PC release daemon, and CLI plugin (`0 cr`) |
| `@aisaaskit/plugin-growth-widgets` | `plugins/growth-widgets` | Tier 3 | Waitlist queue, two-sided referral rewards, feedback intake with Console forwarding, and XSS-safe embeddable scripts |
| `@aisaaskit/plugin-pseo` | `plugins/pseo` | Tier 3 | Declarative Programmatic SEO & GEO manifest validator (anti-thin-content & FAQ-JSON-LD parity), Sitemap/llms.txt/Schema generator, and CLI plugin |
| `@aisaaskit/plugin-async-jobs` | `plugins/async-jobs` | Tier 3 | Persistent SQL resumable async job state machine, Edge-universal SSE progress streaming, and credits-backed failure auto-refunds |
| `@aisaaskit/plugin-billing-dodo` | `plugins/billing-dodo` | Tier 3 | Dodo Payments Merchant-of-Record billing driver: Standard Webhooks HMAC-SHA256 verification, canonical event normalization, and Edge-safe checkout |
| `aisaaskit` | `packages/aisaaskit` | Tier 4 | Top-level CLI distribution bundling `@aisaaskit/cli` and `@aisaaskit/plugin-patrol` (`npx aisaaskit ...`) |
| `create-aisaaskit` | `packages/create-aisaaskit` | Tier 4 | Interactive & zero-config project initializer (`npm create aisaaskit@latest my-app`) |

### Starter Templates

- `templates/tool-first` — Isomorphic React 19 + Hono + Cloudflare Workers + D1 AI/SaaS starter (`$5/mo` Workers Paid ready) with SSR, auth, billing, credits ledger, and 1P telemetry.
- `templates/game-portal` — High-CLS-discipline HTML5 game portal & solver starter wired with `@aisaaskit/game-sdk`.

---

## Bundled AI Agent Skills (14 `aisaaskit-*` Skills)

All 14 skills live under [`skills/`](./skills) and encode deterministic CLI pipelines and verification gates:

| Skill | Layer / Role | Purpose |
| --- | --- | --- |
| `aisaaskit-project-lifecycle` | L0 Entry | Primary single-project lifecycle router (`S0`–`S5`) for Solo Local and Console Connected modes |
| `aisaaskit-platform-evolve` | L0 Entry · Loop 4 | Platform self-evolution (`M0`–`M4`), fleet friction triage, Wiki curation, and blind-replay gates |
| `aisaaskit-site-discovery` | L1 Workflow | `S0` pre-build niche discovery, keyword volume, SERP/domain checks, and competitor paywall gap validation |
| `aisaaskit-dev` | L1 Workflow | `S1`–`S4` project scaffolding, Tier-1 adoption, capability wiring, AppGraph verification, and Cloudflare deploy |
| `aisaaskit-project-walkthrough` | L1 Workflow | AppGraph-targeted QA-isolated browser walkthrough, billing/MCP smoke check, and 8-dim visual/UX gate |
| `aisaaskit-intake-triage` | L1 Ops | Front-desk request triage across CLI/Console: live data Q&A, ambiguity checks, and work-order dispatch |
| `aisaaskit-loop-qa` | L1 Loop 1 | Single-site bug & incident repair orchestrator (`L1_saas_qa_repair`) in isolated git worktrees |
| `aisaaskit-loop-sdk` | L1 Loop 2 | Shared SDK, CLI & template repair (`L2_sdk_cli_qa_repair`) with 4-tier architecture boundary checks |
| `aisaaskit-loop-growth` | L1 Loop 3 | 8D growth audits, D1 funnel drop forensics, SEO/GEO acquisition, unit economics, and conversion experiments |
| `aisaaskit-research` | L2 Specialist | Read-only deep topic feasibility synthesis and 6D competitor teardowns |
| `aisaaskit-seo-geo` | L2 Guard | Technical SEO/GEO guard: zero-JS SSR first paint, canonical/hreflang, JSON-LD parity, CLS, and IndexNow |
| `aisaaskit-ui-craft` | L2 Guard | Domain aesthetic profiles, pre-UI Design Brief, anti-AI-slop layout guards, and scored 8-dim screenshot critique |
| `aisaaskit-game-release` | L2 Extension | HTML5 game portal & mini-game release budgets, channel packs, canvas QA, and ad hygiene audits |
| `aisaaskit-ml-loop` | L2 Extension | 3–5B vertical small-model flywheel: PII-redacted traces, LoRA training, golden evals, and canary routing |

---

## Monorepo Development

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run test
```

## License

Released under the [MIT License](./LICENSE).
