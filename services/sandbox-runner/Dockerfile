# Build from the monorepo root:
#   docker build -f services/sandbox-runner/Dockerfile -t aisaas-sandbox-runner .
FROM node:22-slim AS builder

WORKDIR /build

# Install build-only TypeScript toolchain outside services/sandbox-runner/package.json
# so npm never attempts to resolve pnpm workspace:* devDependencies used only by E2E tests.
RUN npm install --no-save --no-audit --no-fund typescript@5.8.2 @types/node@22

COPY tsconfig.base.json ./tsconfig.base.json
COPY services/sandbox-runner/package.json ./services/sandbox-runner/package.json
COPY services/sandbox-runner/tsconfig.json ./services/sandbox-runner/tsconfig.json
COPY services/sandbox-runner/src ./services/sandbox-runner/src

RUN ./node_modules/.bin/tsc -p services/sandbox-runner/tsconfig.json

FROM node:22-slim AS runtime

# NOTE: Intended for local dev, CI, single-tenant self-hosting, or running inside a
# hard-isolated microVM / gVisor / Kata runtime. For public multi-tenant production,
# prefer Cloudflare Containers (@cloudflare/sandbox) or E2B via @aisaaskit/agent/sandbox.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap python3 jq ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 10001 --shell /bin/sh sandbox \
  && mkdir -p /app /data \
  && chown -R sandbox:sandbox /app /data

WORKDIR /app

COPY --from=builder --chown=sandbox:sandbox /build/services/sandbox-runner/package.json ./package.json
COPY --from=builder --chown=sandbox:sandbox /build/services/sandbox-runner/dist ./dist

ENV HOST=0.0.0.0 \
    PORT=8788 \
    SANDBOX_DATA_DIR=/data \
    SANDBOX_ISOLATION=auto \
    SANDBOX_DISABLE_NETWORK=true

USER sandbox

EXPOSE 8788

CMD ["node", "dist/cli.js"]
