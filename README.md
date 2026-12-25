# AISaaS Kit

**Ship & autonomously grow profitable AI SaaS on Cloudflare Workers.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![npm version](https://img.shields.io/npm/v/@aisaaskit/kit.svg)](https://www.npmjs.com/package/@aisaaskit/kit)
[![Live GEO Auditor](https://img.shields.io/badge/Live_GEO_Auditor-aisaaskit.app%2Faudit-10b981)](https://aisaaskit.app/audit)

**AISaaS Kit** is an MIT-licensed, Edge-first TypeScript SDK, CLI, and 14-skill agent toolkit built for **Cloudflare Workers + D1 + R2**. Run your entire AI SaaS backend on a $5/mo zero-markup edge runtime—with Stripe, Paddle, Polar & Creem commerce, 14-day refund-hold Hybrid Credits FinOps, approval-gated Agents + hosted `/mcp` servers, 15-rule 2026 GEO/SSR auditing, and RFC 8058 lifecycle email.

- **Website & Docs:** [https://aisaaskit.app](https://aisaaskit.app) · [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **Free 10-Second GEO & Edge SSR Auditor:** [https://aisaaskit.app/audit](https://aisaaskit.app/audit)
- **Live Read-Only Docs MCP Server:** `https://aisaaskit.app/mcp` ([Server Card](https://aisaaskit.app/.well-known/mcp/server-card.json))

---

## Quick Start

### 1. Audit any live URL in 10 seconds (zero install)

Run all 15 empirical 2026 AI Search / GEO & Edge SSR checks against your production site right from the terminal:

```bash
npx aisaaskit qa seo --url https://your-site.com
```

### 2. Scaffold a new Edge-first AI SaaS app

```bash
npm create aisaaskit@latest my-app
cd my-app
pnpm install
npx aisaaskit doctor --json
npx aisaaskit project verify --strict --json
```

Or install the CLI globally:

```bash
npm i -g aisaaskit
aisaaskit project init my-app --template tool-first
```

---

## Why Cloudflare Workers + AISaaS Kit?

| Pain Point | What AISaaS Kit Ships Out of the Box |
| --- | --- |
| **$200+/mo idle infra tax** | Runs on Cloudflare Workers, D1, and R2 ($5/mo Workers Paid plan) with zero seat or token markup. |
| **14-day refund & credit-drain abuse** | `@aisaaskit/kit/commerce` (Stripe, Paddle, Polar & Creem) + `@aisaaskit/kit/credits` (atomic `reserve -> commit/release`, intro refund-window credit holds, pro-rata clawbacks). |
| **Invisible to ChatGPT, Claude & Perplexity** | `@aisaaskit/kit/seo` + `aisaaskit qa seo` enforce 15 empirical 2026 GEO/SSR gates: zero-JS first paint, Answer Capsules, `<details>` ↔ `FAQPage` parity, `/llms.txt`, raster 1200×630 OG, AI crawler checks. |
| **Bolted-on agent loops & unsafe shells** | `@aisaaskit/kit/agent`, `@aisaaskit/kit/mcp-server`, `@aisaaskit/kit/workspace-fs`, and `@aisaaskit/kit/sandbox` (Cloudflare Containers / E2B microVMs / local HTTP runner) with budget caps & tool approvals. |
| **Broken deliverability** | `@aisaaskit/kit/email` with Resend + RFC 8058 one-click unsubscribe headers and suppression hygiene. |

---

## Packages & Plugins (`v0.3.33`)

| Package | Version | Description |
| --- | --- | --- |
| [`@aisaaskit/kit`](./packages/kit) | `0.3.33` | Modular Cloudflare Workers SDK (29 subpath exports: `auth`, `commerce`, `credits`, `ai`, `agent`, `mcp-server`, `mcp-client`, `seo`, `email`, `workspace-fs`, `sandbox`, `analytics`, `edge`, `http`, `flags`, ...) |
| [`@aisaaskit/core`](./packages/core) | `0.3.33` | Core contracts, Zod schemas, AppGraph specification, and structured exit codes |
| [`@aisaaskit/cli`](./packages/cli) | `0.3.33` | CLI engine for scaffolding, `qa seo`, AppGraph contract verification, D1 migrations, evals, and deploy plans |
| [`aisaaskit`](./packages/aisaaskit) | `0.3.33` | Global / `npx aisaaskit` CLI entrypoint |
| [`create-aisaaskit`](./packages/create-aisaaskit) | `0.3.33` | `npm create aisaaskit@latest` project initializer |
| [`@aisaaskit/sandbox-runner`](./packages/sandbox-runner) | `0.3.33` | Zero-dependency HTTP sandbox RPC runner for local dev, CI, and trusted single-tenant self-hosting |
| [`@aisaaskit/extractors`](./packages/extractors) | `0.1.2` | Web, video, transcript, and comment extraction pipelines |
| [`@aisaaskit/plugin-patrol`](./plugins/patrol) | `0.3.33` | Autonomous L1–L4 patrol orchestrator and 2PC release daemon |
| [`@aisaaskit/plugin-ml`](./plugins/ml) | `0.2.4` | Dataset curation, eval, vertical 3–5B model fine-tuning, and 4-tier routing |
| [`@aisaaskit/plugin-game`](./plugins/game) | `0.2.2` | HTML5 game/solver portal build, PokiSDK/CrazyGames bridge, and AdSense hygiene gates |

---

## 14 Official Coding-Agent Skills

Install and sync all 14 L1–L4 skills (`aisaaskit-dev`, `aisaaskit-site-discovery`, `aisaaskit-app-walkthrough`, `seo-geo-component-guard`, `aisaaskit-ui-craft`, `aisaaskit-ml-loop`, `aisaaskit-game-release`, `wf-saas-qa-repair`, `wf-saas-growth-conversion`, and more) into Claude Code, Codex, Cursor, or Antigravity:

```bash
npx aisaaskit skill list
npx aisaaskit skill install --all
```

---

## Connect the Docs MCP Server

Point any MCP-compatible client (Claude Desktop, Cursor, Windsurf, Codex) to the public read-only Streamable HTTP server:

```json
{
  "mcpServers": {
    "aisaaskit-docs": {
      "url": "https://aisaaskit.app/mcp"
    }
  }
}
```

Tools exposed: `search_docs`, `list_packages`, and `generate_agent_setup`.

---

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md) for guidelines.

---

## License

MIT © 2026 AISaaS Kit Contributors. See [LICENSE](./LICENSE).
