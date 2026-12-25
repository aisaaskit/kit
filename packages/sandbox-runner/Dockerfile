FROM node:22-slim

# NOTE: Intended for local dev, CI, single-tenant self-hosting, or running inside a
# hard-isolated microVM / gVisor / Kata runtime. For public multi-tenant production,
# prefer Cloudflare Containers (@cloudflare/sandbox) or E2B via @aisaaskit/kit/sandbox.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap python3 jq ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 10001 --shell /bin/sh sandbox \
  && mkdir -p /app /data \
  && chown -R sandbox:sandbox /app /data

WORKDIR /app

COPY --chown=sandbox:sandbox package.json ./
COPY --chown=sandbox:sandbox dist ./dist

ENV HOST=0.0.0.0 \
    PORT=8788 \
    SANDBOX_DATA_DIR=/data \
    SANDBOX_ISOLATION=auto \
    SANDBOX_DISABLE_NETWORK=true

USER sandbox

EXPOSE 8788

CMD ["node", "dist/cli.js"]
