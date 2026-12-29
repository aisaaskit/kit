# `@aisaaskit/sandbox-runner`

Zero-dependency HTTP sandbox runner implementing the RPC protocol consumed by `@aisaaskit/agent/sandbox` (`createHttpSandboxAdapter` and `createCloudflareSandboxAdapter`).

> **Security & Deployment Positioning**
> `@aisaaskit/sandbox-runner` shares the host Linux kernel (`bwrap` namespaces or `process` fallback) and is intended for **local development, CI, and single-tenant / trusted self-hosting**.
>
> **Do NOT expose it directly to untrusted public multi-tenant workloads.** For public multi-tenant production, use hardware microVM isolation:
> - **Cloudflare Containers (`@cloudflare/sandbox`)** via `createCloudflareNativeSandboxAdapter` from `@aisaaskit/agent/sandbox` (recommended for Cloudflare Workers apps)
> - **E2B Firecracker MicroVMs (`e2b`)** via `createE2BSandboxAdapter` from `@aisaaskit/agent/sandbox`
> - Or run this container inside a hard-isolated outer runtime (gVisor, Kata Containers, or dedicated microVMs)

## Endpoints

Both URL formats are supported identically:

- Gateway mode: `POST /sandboxes/:sandboxId/<op>` (`createHttpSandboxAdapter`)
- Direct container mode: `POST /<op>` with `x-sandbox-id` header or `body.sandboxId` (`createCloudflareSandboxAdapter` / Cloudflare Containers)

Supported operations:
- `GET /healthz` (unauthenticated) -> `{ ok, isolation, version, streaming: true, multiTenantSafe: false, limits }`
- `POST .../exec` -> `{ exitCode, stdout, stderr, durationMs, timedOut }`
- `POST .../exec/stream` -> `text/event-stream` (same body, auth, isolation, timeout and output caps as `exec`):
  - `event: stdout` / `event: stderr` with `data: {"chunk":"..."}` (UTF-8 safe, flushed as output arrives)
  - final `event: exit` with `data: {"exitCode","durationMs","timedOut","cancelled","truncated"}`
  - `: ping` comment every 15s; if the client disconnects before exit, the process group is SIGKILLed
- `POST .../files/read` -> `{ exists, content, size, contentType, updatedAt }`; pass `encoding: "base64"` to get raw bytes as `{ ..., content: <base64>, encoding: "base64" }` (default `utf8`)
- `POST .../files/write` -> `{ size, contentType, updatedAt }`; pass `encoding: "base64"` with base64 `content` to write raw bytes (limit applies to decoded size, invalid base64 → 400). The kit adapter does this automatically for non-UTF-8 `Uint8Array` content and exposes `fs.readBytes()`.
- `POST .../files/list` -> `{ files: [{ path, size, contentType, updatedAt, type: "file" }] }`
- `POST .../files/stat` -> `{ exists, size, contentType, updatedAt, type }`
- `POST .../files/delete` -> `{ deleted }`
- `POST .../destroy` -> `{ ok: true }`

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (non-loopback requires `SANDBOX_API_KEY`) |
| `PORT` | `8788` | Listening TCP port |
| `SANDBOX_API_KEY` | — | Bearer token required on all `POST` endpoints |
| `SANDBOX_DATA_DIR` | `<tmpdir>/aisaas-sandbox-runner` | Root directory storing per-sandbox workspaces |
| `SANDBOX_WORKSPACE_ROOT` | `/workspace` | Virtual POSIX workspace root |
| `SANDBOX_ISOLATION` | `auto` | `auto` (requires Linux `bwrap` on CLI startup unless `--allow-unsandboxed-host` or `SANDBOX_ALLOW_HOST_PROCESS=1` is set), `bwrap`, or `process` |
| `SANDBOX_ALLOW_HOST_PROCESS` | `false` | Explicit opt-in (`1` / `true`) allowing CLI `auto` mode to run unsandboxed host processes when Linux `bwrap` is unavailable (equivalent to `--allow-unsandboxed-host`) |
| `SANDBOX_DISABLE_NETWORK` | `false` (`true` in Dockerfile) | Adds `--unshare-net` in `bwrap` mode for every exec (requests cannot re-enable it). When `false`, an `exec`/`exec/stream` body may pass `network: "off"` to unshare the network for that call (`bwrap` only; ignored in `process` mode) |
| `SANDBOX_MAX_TIMEOUT_MS` | `60000` | Upper bound for `exec` timeout |
| `SANDBOX_MAX_OUTPUT_BYTES` | `524288` | Per-stream (`stdout`/`stderr`) capture cap |
| `SANDBOX_MAX_BODY_BYTES` | `16777216` | Maximum JSON request body size |
| `SANDBOX_MAX_FILE_BYTES` | `10485760` | Maximum read/write file size |
| `SANDBOX_MAX_WORKSPACE_BYTES` | `104857600` (100 MiB) | Per-sandbox workspace disk quota (returns `413` when exceeded; also enforces POSIX `ulimit -f`) |
| `SANDBOX_MAX_CONCURRENT_EXECS` | `8` | Global concurrent `/exec` and `/exec/stream` cap (returns `429` when exceeded) |
| `SANDBOX_IDLE_TTL_MS` | `3600000` (1 hour) | Idle TTL before unused sandbox directories are automatically purged (`0` disables GC) |
| `SANDBOX_MAX_CPU_SECONDS` | — | Optional per-exec CPU seconds limit (`ulimit -t`) |
| `SANDBOX_MAX_PROCESSES` | — | Optional per-exec process cap (`ulimit -u` and `systemd-run TasksMax` on Linux) |
| `SANDBOX_MAX_MEMORY_MB` | — | Optional per-exec memory cap in MiB (enforced via `systemd-run --user --scope` on Linux when available) |

## Local Run

```bash
pnpm --filter @aisaaskit/sandbox-runner build
# Linux host with bwrap:
SANDBOX_API_KEY="dev-secret-key" pnpm --filter @aisaaskit/sandbox-runner start
# macOS / non-bwrap local dev (explicit opt-in required):
SANDBOX_API_KEY="dev-secret-key" node services/sandbox-runner/dist/cli.js --allow-unsandboxed-host
```

Connect from `@aisaaskit/agent/sandbox`:

```ts
import { createHttpSandboxAdapter, createSandboxTools } from '@aisaaskit/agent/sandbox'

const sandbox = createHttpSandboxAdapter({
  baseUrl: 'http://127.0.0.1:8788',
  apiKey: process.env.SANDBOX_API_KEY,
  sandboxId: 'session-123',
})

const tools = createSandboxTools(sandbox)
```

## Production Alternatives (Recommended for Multi-Tenant SaaS)

### Cloudflare Containers (`@cloudflare/sandbox`)

```ts
import { createCloudflareNativeSandboxAdapter } from '@aisaaskit/agent/sandbox'
import { Files } from '@cloudflare/sandbox'

// Inside a Durable Object with `ctx.container` (Sandbox SDK 1.0+):
const sandbox = createCloudflareNativeSandboxAdapter({
  sandboxId: sessionId,
  container: this.ctx.container,
  files: new Files(this.ctx.container),
})
```

### E2B Managed Firecracker MicroVMs (`e2b`)

```ts
import { createE2BSandboxAdapter } from '@aisaaskit/agent/sandbox'
import { Sandbox } from 'e2b'

const sandbox = createE2BSandboxAdapter({
  sandboxId: sessionId,
  sandbox: () => Sandbox.create({ apiKey: env.E2B_API_KEY }),
  knownSecrets: [env.E2B_API_KEY],
})
```

## Docker Run (Single-Tenant / Outer MicroVM Isolation)

Run from the monorepo root (the multi-stage Dockerfile compiles TypeScript automatically without pre-building on the host):

```bash
docker build -f services/sandbox-runner/Dockerfile -t aisaas-sandbox-runner .

docker run --rm -p 8788:8788 \
  -e SANDBOX_API_KEY="replace-with-strong-secret" \
  aisaas-sandbox-runner
```
