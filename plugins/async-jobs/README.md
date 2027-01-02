# @aisaaskit/plugin-async-jobs

Durable SQL async job state machine (Cloudflare D1, SQLite, PostgreSQL, MySQL), atomic credits-backed job runner with automatic failure/timeout refunds, and Edge-universal SSE progress streaming for AISaaS Kit.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/plugin-async-jobs @aisaaskit/kit @aisaaskit/core
# or
npm install @aisaaskit/plugin-async-jobs @aisaaskit/kit @aisaaskit/core
```

## Quickstart

```ts
import { createCloudflareD1Adapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger, createSqlCreditsLedgerStore } from '@aisaaskit/kit/credits'
import {
  SqlResumableJobStore,
  createJobRunnerWithCredits,
  createJobSseStreamResponse,
} from '@aisaaskit/plugin-async-jobs'

export async function startAuditJob(d1: D1Database, accountId: string, idempotencyKey: string) {
  const db = createCloudflareD1Adapter(d1)
  const store = new SqlResumableJobStore(db)
  const credits = createCreditsLedger(createSqlCreditsLedgerStore(db))
  await Promise.all([store.init(), credits.init()])

  const runner = createJobRunnerWithCredits({ store, credits })
  const outcome = await runner.runJob({
    jobType: 'deep_seo_audit',
    accountId,
    idempotencyKey,
    creditsCost: 20,
    run: async (ctx) => {
      await ctx.updateProgress(50, 'Auditing structured data')
      return { pagesChecked: 12, score: 95 }
    },
  })
  return createJobSseStreamResponse(store, outcome.job.jobId)
}
```

## Key Exports

- `SqlResumableJobStore`, `buildAsyncJobsSchemaStatements`, `ASYNC_JOBS_SCHEMA_SQL` — Portable SQLite/D1, PostgreSQL, and MySQL job store with idempotency keys and lease fencing
- `createJobRunnerWithCredits` — Reserves credits before job start, settles actual usage on completion, and refunds 100% on error or timeout
- `createJobSseStreamResponse` — Web-standard `ReadableStream` Server-Sent Events endpoint for live progress & terminal results
- `JobLeaseLostError`, `isJobLeaseLostError` — Attempt-fenced lease loss detection for reclaimed workers

## License

MIT
