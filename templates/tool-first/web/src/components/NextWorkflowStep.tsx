import { useMemo } from 'react'
import { ArrowRight } from 'lucide-react'
import {
  resolveNextWorkflowSteps,
  type WorkflowHandoffContext,
  type WorkflowStepDefinition,
} from '@aisaaskit/kit/workflow-handoff'
import { tracker } from '../lib/tracker'
import { Badge } from './ui/badge'

export interface NextWorkflowStepProps {
  steps: readonly WorkflowStepDefinition[]
  context: WorkflowHandoffContext
  allowedOrigins?: readonly string[]
  heading?: string
  subtitle?: string
  className?: string
}

export function NextWorkflowStep({
  steps,
  context,
  allowedOrigins,
  heading = 'Next Workflow Step',
  subtitle = 'Carry your current inputs straight into the next check without re-typing.',
  className = '',
}: NextWorkflowStepProps) {
  const resolvedSteps = useMemo(
    () =>
      resolveNextWorkflowSteps(steps, context, {
        allowedOrigins,
        currentOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
      }),
    [allowedOrigins, context, steps],
  )

  if (resolvedSteps.length === 0) return null

  return (
    <section
      aria-label={heading}
      data-workflow-handoff="true"
      className={`rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 ${className}`.trim()}
    >
      <div className="mb-3">
        <h4 className="m-0 text-xs font-semibold tracking-wider text-zinc-700 uppercase">
          {heading}
        </h4>
        {subtitle && <p className="mt-1 mb-0 text-xs text-zinc-500">{subtitle}</p>}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {resolvedSteps.map((step) => (
          <div
            key={step.id}
            className="flex flex-col justify-between gap-3 rounded-lg border border-zinc-200/90 bg-white p-3.5"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <h5 className="m-0 text-xs font-semibold text-zinc-900">{step.title}</h5>
                {step.badge && (
                  <Badge variant={step.requiresPro ? 'default' : 'secondary'}>{step.badge}</Badge>
                )}
              </div>
              <p className="mt-1.5 mb-0 text-xs leading-relaxed text-zinc-600">
                {step.description}
              </p>
            </div>

            <div>
              <a
                href={step.href}
                data-track="workflow_next_step_clicked"
                data-from-tool={step.trackingProps.from_tool}
                data-to-tool={step.trackingProps.to_tool}
                onClick={() => {
                  tracker.track('workflow_next_step_clicked', step.trackingProps)
                  void tracker.flush()
                }}
                className="inline-flex items-center gap-1.5 rounded-md bg-zinc-950 px-3 py-1.5 text-xs font-semibold text-white no-underline transition-colors hover:bg-zinc-800"
              >
                {step.ctaLabel}
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
