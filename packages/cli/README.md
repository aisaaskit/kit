# @aisaaskit/cli

Unified CLI engine behind `aisaaskit` — lifecycle verification, technical SEO/GEO auditing, repo adoption, database & secret provisioning, Cloudflare deployment, growth diagnostics, and JSON-first AI coding-agent automation.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
npm install -g aisaaskit
# or invoke directly via @aisaaskit/cli / npx
npx aisaaskit --help
```

## Quickstart (CLI & Programmatic JSON Envelope Parsing)

```bash
# Instant 10-second technical SEO + GEO audit (zero login, 0 credits)
npx aisaaskit project qa seo --url https://your-site.com --json

# Adopt into an existing repository & verify AppGraph contracts
npx aisaaskit project adopt --dir .
npx aisaaskit project verify --json
```

```ts
import { execFileSync } from 'node:child_process'
import { CliEnvelopeSchema } from '@aisaaskit/contracts/cli'

const raw = execFileSync('npx', ['aisaaskit', 'project', 'verify', '--json'], {
  encoding: 'utf8',
})
const envelope = CliEnvelopeSchema.parse(JSON.parse(raw))
if (!envelope.ok) {
  throw new Error(`Verification failed: ${envelope.error?.reason ?? envelope.status}`)
}
```

## Key Command Domains

- `aisaaskit next` / `aisaaskit schema --json` — Stage-aware next-action router and machine-readable CLI schema introspection
- `aisaaskit project` — `init`, `adopt`, `verify`, `graph`, `db`, `env`, `deploy`, and `qa` (`smoke`, `walkthrough`, `seo`)
- `aisaaskit discover` — Market brief, keyword KD/CPC fit, SERP/paywall teardowns, and Karpathy LLM Wiki queries
- `aisaaskit growth` — 8D growth audits, funnel diagnostics, unit economics, GSC/Bing sync, IndexNow, and conversion experiments
- `aisaaskit console` & `aisaaskit ops` — Encrypted Vault credential execution (`cred exec`), tickets, patrol runner, and fleet telemetry
- `aisaaskit skill` & `aisaaskit plugin` — Install AI coding-agent skills (`--agent all`) and CLI plugins

## License

MIT
