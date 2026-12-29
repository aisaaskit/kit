# Contributing to AISaaS Kit

Thank you for contributing to **AISaaS Kit**!

## Prerequisites

- **Node.js**: `>= 22.5.0`
- **pnpm**: `>= 9.0.0` (lockfile v9)

## Local Setup

```bash
git clone https://github.com/aisaaskit/kit.git
cd kit
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run test
```

## Architecture Boundaries

AISaaS Kit enforces strict package boundaries via `node packages/cli/dist/bin.js ops meta gate --dir . --json`:

1. **Edge Purity (`packages/{core,contracts,kit,agent,game-sdk,extractors}`)**:
   - Zero `node:*` builtin imports, zero bare `Buffer.*`, and zero `process.env` reads in runtime source files.
2. **Dependency Direction**:
   - `@aisaaskit/core` depends only on `zod`.
   - Runtime SDKs (`kit`, `agent`, `game-sdk`, `extractors`) must never depend on `@aisaaskit/contracts`, `@aisaaskit/cli`, or `plugins/*`.
   - `services/sandbox-runner` has zero runtime dependencies on SDK or contracts packages.
3. **Secret Hygiene**:
   - Never commit `.env*`, `.dev.vars*`, or plaintext credentials. Always use secret references (`env:VAR_NAME` or `secret://...`).

## Pull Request Checklist

- Add or update unit tests covering both happy paths and failure/adversarial cases.
- Ensure `pnpm run build`, `pnpm run typecheck`, and `pnpm run test` pass cleanly.
- Keep changes focused and backward-compatible across public CLI schemas and SDK exports.
