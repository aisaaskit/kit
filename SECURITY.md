# Security Policy

## Supported Versions

Security fixes are backported to the latest minor release line of `@aisaaskit/*` packages.

| Version | Supported |
| --- | --- |
| `0.3.x` | Yes |
| `< 0.3.0` | No — please upgrade to `^0.3.33` |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, email **security@aisaaskit.app** (or open a [GitHub Private Security Advisory](https://github.com/aisaaskit/kit/security/advisories/new)) with:

- Affected package(s) and version(s) (for example, `@aisaaskit/kit@0.3.33` or `@aisaaskit/sandbox-runner@0.3.33`)
- Minimal reproduction steps or proof-of-concept
- Potential impact (auth bypass, SSRF, sandbox escape, webhook signature forgery, credit ledger race condition, XSS/CSP bypass)

We acknowledge security reports within 48 hours and aim to issue a coordinated fix and advisory within 7 days for critical vulnerabilities.

## Hardening & Deployment Boundaries

- **Sandbox isolation (`@aisaaskit/sandbox-runner`)**: The local HTTP sandbox runner shares the host Linux kernel (`bwrap` or `process` fallback) and is designed for local dev, CI, and trusted single-tenant environments. For untrusted multi-tenant workloads, use hardware microVMs via `createCloudflareNativeSandboxAdapter` (Cloudflare Containers) or `createE2BSandboxAdapter` (E2B Firecracker).
- **Webhook verification (`@aisaaskit/kit/commerce`)**: Always pass raw request bodies to Stripe (`Stripe-Signature`), Paddle (`Paddle-Signature`), Polar (`webhook-signature`), and Creem (`creem-signature`) HMAC verification and keep webhook signing secrets in Cloudflare Workers secrets (`wrangler secret put`), never committed in `wrangler.jsonc`.
- **SSRF & outbound fetches**: Use `@aisaaskit/kit/http` (`safeFetch`) for user-supplied URLs to block private/loopback IP ranges and metadata endpoints.
- **No secrets in repo**: Never commit `.env*`, API keys, Cloudflare tokens, or production D1 database IDs.
