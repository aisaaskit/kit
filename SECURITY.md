# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.7.x` | Yes |
| `< 0.7.0` | Upgrade to `>= 0.7.14` recommended |

## Reporting a Vulnerability

Please **do not** open public GitHub issues for undisclosed security vulnerabilities.

Instead, report security issues privately via:
- GitHub Private Vulnerability Reporting on [`github.com/aisaaskit/kit`](https://github.com/aisaaskit/kit/security/advisories/new), or
- Emailing `security@aisaaskit.app` with reproduction steps, affected package(s), and impact assessment.

We aim to acknowledge reports within 48 hours and coordinate a fix and advisory release promptly.

## Built-in Security Posture

- **Config Secret Scanning**: `@aisaaskit/core` `defineConfig()` and `SiteConfigSchema` reject plaintext API keys, tokens, webhook secrets, and private keys at load time.
- **Fail-Closed Code Sandbox**: `@aisaaskit/sandbox-runner` requires Linux `bubblewrap` (`bwrap`) namespace isolation by default on CLI startup and refuses silent fallback to unsandboxed host shells unless explicitly opted in for local development.
- **Multi-Tenant Guidance**: `@aisaaskit/sandbox-runner` shares the host Linux kernel and is designed for local dev, CI, or single-tenant workloads. Use Cloudflare Containers (`@cloudflare/sandbox`) or E2B Firecracker microVMs for untrusted multi-tenant production workloads.
