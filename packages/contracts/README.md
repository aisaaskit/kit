# @aisaaskit/contracts

Typed platform contracts for AISaaS Kit — CLI JSON envelopes and exit codes, Console/Dashboard API path builders, LoopLog autonomous telemetry schemas, A4 autonomy guardrails, and dual-line SDK semver compliance checks.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/contracts @aisaaskit/core zod
# or
npm install @aisaaskit/contracts @aisaaskit/core zod
```

## Quickstart

```ts
import {
  CliEnvelopeSchema,
  EXIT_CODES,
  controlApiPath,
  evaluateSdkVersionCompliance,
  projectApiPath,
} from '@aisaaskit/contracts'

const eventsUrl = projectApiPath('my-saas', 'production', 'events/batch')
const vaultUrl = controlApiPath('credentials/resolve')

const envelope = CliEnvelopeSchema.parse({
  schema_version: 1,
  command_id: 'project.verify',
  ok: true,
  status: 'completed',
  verdict: 'passed',
  data: { eventsUrl, vaultUrl, exitCode: EXIT_CODES.OK },
})

const compliance = evaluateSdkVersionCompliance({
  installedVersion: '0.8.6',
  latestStable: '0.8.6',
})
```

## Key Subpath Exports

- `@aisaaskit/contracts/cli` — `CliEnvelopeSchema`, `CliErrorSchema`, `EXIT_CODES`, `RECONCILING_REQUIRED`
- `@aisaaskit/contracts/dashboard-api` — `projectApiPath`, `controlApiPath`, and Console control-plane payload schemas
- `@aisaaskit/contracts/looplog` — Structured LoopLog execution trace schemas for QA, SDK, Growth, and Platform Evolution loops
- `@aisaaskit/contracts/orchestration` — Ticket state-machine transitions, risk classifications, and A4 human-approval gate contracts
- `@aisaaskit/contracts/version-policy` — `parseSemver`, `compareSemver`, `satisfiesSemverRange`, `evaluateSdkVersionCompliance`

## License

MIT
