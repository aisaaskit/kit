# AISaaS Kit (`v0.7.11`)

Open-source SDK, CLI, templates, and AI agent skills for scaffolding, verifying, deploying, and operating **Edge-first AI SaaS applications** and **HTML5 game portals** on Cloudflare Workers.

- **Website**: [https://aisaaskit.app](https://aisaaskit.app)
- **License**: [MIT](./LICENSE)
- **Runtime**: Node.js >= 22.5 (CLI & tooling) · Cloudflare Workers / WinterCG Edge (runtime SDKs)

---

## Quickstart

Scaffold a new Edge-first AI SaaS app or HTML5 game portal in seconds:

```bash
npm create aisaaskit@latest my-app
cd my-app
pnpm install
pnpm run dev
```

Run a standalone technical SEO & GEO readiness audit against any live URL without global installation:

```bash
npx aisaaskit project qa seo --url https://your-app.com
```

Verify AppGraph contracts, environment isolation, and static SEO guards locally:

```bash
npx aisaaskit project verify --json
```

Install the 14 bundled AI coding-agent skills globally (Claude Code, Codex, Cursor, Gemini / Antigravity):

```bash
npx aisaaskit skill install --global --agent all
```

---

## Packages (11 MIT Packages · `v0.7.11`)

AISaaS Kit follows a strict **4-Tier Architecture** keeping Edge/browser runtime packages completely free of `node:*` builtins and platform CLI coupling:

| Package | Path | Tier | Description |
| --- | --- | --- | --- |
| `@aisaaskit/core` | `packages/core` | Tier 1 | Edge-safe core primitives: `defineConfig`, plaintext-secret guards, `defineAction`, AppGraph DAG diffing, and `defineTracking` schemas |
| `@aisaaskit/contracts` | `packages/contracts` | Tier 2 | Typed platform contracts: CLI envelopes, exit codes `0..9`, Dashboard API paths, LoopLog schemas, A4 guardrails, and dual-line version policy |
| `@aisaaskit/kit` | `packages/kit` | Tier 2 | Full-stack Cloudflare Workers runtime SDK: auth, billing (Paddle/Stripe/Polar/Creem), credits ledger, D1/R2, AI routing, SSRF guards, and SEO/GEO |
| `@aisaaskit/game-sdk` | `packages/game-sdk` | Tier 2 | Zero-Node browser & Edge SDK for HTML5 game portals: typed iframe `postMessage` bridge, kids-safe ad hygiene guards, and daily challenges |
| `@aisaaskit/extractors` | `packages/extractors` | Tier 2 | Edge-compatible web, video, transcript, comment, DNS-over-HTTPS, local PDF, and technical SEO site-audit extractors |
| `@aisaaskit/agent` | `packages/agent` | Tier 3 | AI agent runtime: tool execution loops, MCP client/server, D1/R2 virtual workspace FS, eval harness, and HTTP/Cloudflare/E2B sandbox adapters |
| `@aisaaskit/cli` | `packages/cli` | Tier 3 | Core CLI engine powering `project`, `discover`, `growth`, `game`, `ml`, `ops`, `skill`, and `plugin` workflows |
| `@aisaaskit/sandbox-runner` | `services/sandbox-runner` | Tier 3 | Zero-dependency HTTP & SSE sandbox runner with fail-closed Linux `bubblewrap` (`bwrap`) namespace isolation |
| `@aisaaskit/plugin-patrol` | `plugins/patrol` | Tier 3 | Autonomous L1–L4 closed-loop patrol orchestrator, Host-2PC release daemon, and CLI plugin |
| `aisaaskit` | `packages/aisaaskit` | Tier 4 | Top-level CLI distribution bundling `@aisaaskit/cli` and `@aisaaskit/plugin-patrol` (`npx aisaaskit ...`) |
| `create-aisaaskit` | `packages/create-aisaaskit` | Tier 4 | Interactive & zero-config project initializer (`npm create aisaaskit@latest my-app`) |

### Starter Templates

- `templates/tool-first` — Isomorphic React 19 + Hono + Cloudflare Workers + D1 AI/SaaS starter with built-in SSR, auth, billing, and 1P telemetry.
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
