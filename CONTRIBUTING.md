# Contributing to AISaaS Kit

Thanks for your interest in improving **AISaaS Kit** (`github.com/aisaaskit/kit`).

## Local Setup

Requirements:
- **Node.js** `>= 20`
- **pnpm** `10.x` (managed via `packageManager` in root `package.json`)

```bash
git clone https://github.com/aisaaskit/kit.git
cd kit
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## Monorepo Layout

| Directory | Package(s) | Purpose |
| --- | --- | --- |
| `packages/core` | `@aisaaskit/core` | Shared schemas, AppGraph contracts, exit codes, and manifest types |
| `packages/kit` | `@aisaaskit/kit` | Cloudflare Workers runtime SDK (Auth, Stripe/Paddle Commerce, Hybrid Credits, AI/Agent, MCP, GEO/SEO, RFC 8058 Email, WorkspaceFS, Sandbox) |
| `packages/cli` | `@aisaaskit/cli` | CLI engine (`project`, `qa seo`, `db`, `deploy`, `eval`, `skill`, `discover`) |
| `packages/aisaaskit` | `aisaaskit` | Top-level `npx aisaaskit` CLI wrapper |
| `packages/create-aisaaskit` | `create-aisaaskit` | `npm create aisaaskit@latest` project scaffolder |
| `packages/extractors` | `@aisaaskit/extractors` | Web, video, transcript, and comment extraction pipelines |
| `packages/sandbox-runner` | `@aisaaskit/sandbox-runner` | Local/single-tenant HTTP sandbox RPC runner |
| `plugins/game` | `@aisaaskit/plugin-game` | HTML5 game portal build, bridge, ad hygiene, and publishing plugin |
| `plugins/ml` | `@aisaaskit/plugin-ml` | Vertical 3-5B dataset, eval, training, and 4-tier routing plugin |
| `plugins/patrol` | `@aisaaskit/plugin-patrol` | Autonomous L1-L4 patrol orchestrator & 2PC release daemon |
| `skills/` | 14 unified skills | Coding-agent playbooks for Claude Code, Codex, Cursor, and Antigravity |
| `templates/` | `tool-first`, `game-portal` | Starter app templates |

## Pull Request Guidelines

1. **Keep changes focused and minimal.** Match existing TypeScript, ESM (`.js` relative imports), and Cloudflare Workers (`workerd`) compatibility conventions.
2. **Run all verification gates before opening a PR:**
   ```bash
   pnpm build
   pnpm typecheck
   pnpm test
   ```
3. **Preserve `workerd` compatibility in `@aisaaskit/kit`.** Avoid Node-only built-ins in edge runtime modules and bind/wrap `globalThis.fetch` safely when invoking fetch inside Cloudflare Workers.
4. **Update tests and contracts together.** If you add or change a CLI command or skill reference, run the CLI hygiene test suite (`pnpm --filter @aisaaskit/cli test`).
5. **Never commit secrets or private host/site identifiers.** Use generic placeholders (`example.com`, `00000000-...`) in docs, examples, and tests.

## Code of Conduct

Be constructive, direct, and respectful in issues, pull requests, and discussions.
