import type { D1DatabaseLike } from '@aisaaskit/kit/adapters'
import type { ServiceBindingFetcher } from '@aisaaskit/kit/analytics'
import { createEmailSender } from '@aisaaskit/kit/email'
import { runManagedCron } from '@aisaaskit/kit/jobs'
import {
  runWeeklyPatrolBatch,
  type PatrolMonitorRecord,
  type PatrolSnapshot,
  type RunWeeklyPatrolBatchResult,
} from '@aisaaskit/kit/weekly-patrol'

export interface WeeklyPatrolCronEnv {
  DB: D1DatabaseLike
  RESEND_API_KEY?: string
  PATROL_FROM_EMAIL?: string
  PATROL_POSTAL_ADDRESS?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_CONSOLE_URL?: string
  AISAAS_CONTROL_TOKEN?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
}

export interface RunWeeklyPatrolJobOptions {
  env: WeeklyPatrolCronEnv
  appName?: string
  baseUrl?: string
  periodKey?: string
  sendWhenUnchanged?: boolean
  scanTarget: (monitor: PatrolMonitorRecord) => Promise<PatrolSnapshot>
  buildReportUrl?: (monitor: PatrolMonitorRecord, periodKey: string) => string
  buildUnsubscribeUrl?: (monitor: PatrolMonitorRecord) => string
}

/**
 * Reusable Cloudflare Worker Cron skeleton for the Pro weekly auto-patrol loop.
 *
 * Wire into `export default { fetch: app.fetch, async scheduled(_event, env, ctx) { ... } }`:
 * ```ts
 * ctx.waitUntil(runWeeklyPatrolCron({ env, scanTarget: myTargetScanner }))
 * ```
 */
export async function runWeeklyPatrolCron(
  options: RunWeeklyPatrolJobOptions,
): Promise<RunWeeklyPatrolBatchResult> {
  const { env } = options
  const appName = options.appName ?? '{{APP_NAME}}'
  const baseUrl = options.baseUrl ?? 'https://{{DOMAIN}}'
  const fromEmail = env.PATROL_FROM_EMAIL?.trim() || 'alerts@{{DOMAIN}}'

  const sender = env.RESEND_API_KEY?.trim()
    ? createEmailSender({
        provider: 'resend',
        apiKey: env.RESEND_API_KEY.trim(),
        from: fromEmail,
      })
    : createEmailSender({
        provider: 'dry_run',
        from: fromEmail,
      })

  return runManagedCron(
    {
      jobName: 'weekly_patrol',
      projectId: env.AISAAS_PROJECT_ID || '{{APP_SLUG}}',
      scheduleLabel: '0 9 * * 1',
      consoleUrl: env.AISAAS_CONSOLE_URL || env.AISAAS_DASHBOARD_URL,
      controlToken:
        env.AISAAS_CONTROL_TOKEN || env.AISAAS_DASHBOARD_TOKEN || env.DASHBOARD_API_TOKEN,
      serviceBinding: env.DASHBOARD,
    },
    () =>
      runWeeklyPatrolBatch({
        db: env.DB,
        sender,
        appName,
        baseUrl,
        periodKey: options.periodKey,
        sendWhenUnchanged: options.sendWhenUnchanged,
        postalAddress: env.PATROL_POSTAL_ADDRESS,
        scanTarget: options.scanTarget,
        buildReportUrl: options.buildReportUrl,
        buildUnsubscribeUrl: options.buildUnsubscribeUrl,
      }),
  )
}
