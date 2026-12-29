import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Check, Copy, FileText, RotateCcw, Sparkles } from 'lucide-react'
import { createOAuthIntentManager, OAUTH_INTENT_PARAM } from '@aisaaskit/kit/oauth-intent'
import type { WorkflowStepDefinition } from '@aisaaskit/kit/workflow-handoff'
import { getTrackerRequestHeaders, tracker } from '../lib/tracker'
import { NextWorkflowStep } from './NextWorkflowStep'
import { ResultSpacer } from './ResultSpacer'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { DataGrid, type DataGridColumn } from './ui/data-grid'
import { Textarea } from './ui/input'
import {
  SplitPaneLeft,
  SplitPaneRight,
  StudioFrame,
  StudioSplitBody,
  StudioStatusBar,
  StudioTopBar,
} from './ui/split-pane'
import { SegmentedTabs } from './ui/tabs'
import { emitToast } from './ui/toast'

export interface AnalysisResultData {
  operation_id: string
  score: number
  summary: string
  word_count: number
  recommendations: string[]
  generated_at: string
}

export interface ToolWorkbenchProps {
  toolId?: string
  nextWorkflowSteps?: readonly WorkflowStepDefinition[]
  allowedHandoffOrigins?: readonly string[]
  onAnalysisReady?: (payload: { input: string; mode: 'quick' | 'detailed' }) => void
}

interface RecommendationRow {
  id: string
  index: number
  category: 'structure' | 'evidence' | 'depth'
  text: string
}

const SAMPLE_DRAFT = `# Launch Readiness Checklist

Publish clear, verifiable documentation before rolling out changes to production users.
Include a direct reference to your specification at https://example.com/spec so readers and search engines can confirm claims immediately.

## Key Verification Steps
- Confirm heading hierarchy and scannable summary blocks.
- Keep technical claims grounded in measured benchmarks and linked sources.`

function classifyRecommendation(text: string): 'structure' | 'evidence' | 'depth' {
  const lower = text.toLowerCase()
  if (/heading|title|section|structure/.test(lower)) return 'structure'
  if (/link|source|reference|citation|url/.test(lower)) return 'evidence'
  return 'depth'
}

export function ToolWorkbench({
  toolId = 'core_tool',
  nextWorkflowSteps,
  allowedHandoffOrigins,
  onAnalysisReady,
}: ToolWorkbenchProps) {
  const [input, setInput] = useState('')
  const [mode, setMode] = useState<'quick' | 'detailed'>('quick')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<AnalysisResultData | null>(null)
  const [copied, setCopied] = useState(false)
  const [recFilter, setRecFilter] = useState('all')
  const engagedRef = useRef<Promise<unknown> | null>(null)

  const liveWordCount = useMemo(
    () => (input.trim() ? input.trim().split(/\s+/).filter(Boolean).length : 0),
    [input],
  )

  const trackEngagement = useCallback((trigger: 'scroll' | 'tap') => {
    if (engagedRef.current) return engagedRef.current
    tracker.track('page_engaged', { trigger })
    engagedRef.current = tracker.flush().catch(() => {})
    return engagedRef.current
  }, [])

  useEffect(() => {
    const onScroll = () => {
      void trackEngagement('scroll')
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [trackEngagement])

  // Cross-OAuth draft recovery: restores in-progress input/mode seamlessly when returning with ?intent_resume=<id>
  useEffect(() => {
    if (typeof window === 'undefined' || !window.location.search.includes(OAUTH_INTENT_PARAM)) {
      return
    }
    const intentManager = createOAuthIntentManager()
    const { intent, cleanedUrl } = intentManager.consumeFromUrl<{
      input?: string
      mode?: 'quick' | 'detailed'
    }>(window.location)

    if (cleanedUrl && window.history?.replaceState) {
      window.history.replaceState(null, '', cleanedUrl)
    }

    if (intent?.draft && typeof intent.draft === 'object') {
      if (typeof intent.draft.input === 'string' && intent.draft.input.length > 0) {
        setInput(intent.draft.input)
      }
      if (intent.draft.mode === 'quick' || intent.draft.mode === 'detailed') {
        setMode(intent.draft.mode)
      }
      emitToast({
        title: 'Draft restored',
        description: 'Your in-progress draft was restored after sign-in.',
        tone: 'success',
      })
    }
  }, [])

  const handleSubmit = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault()
    setSubmitting(true)
    setError(null)
    await trackEngagement('tap')

    try {
      const res = await fetch('/api/tool/analyze', {
        method: 'POST',
        headers: getTrackerRequestHeaders(),
        body: JSON.stringify({ input, mode }),
      })
      const json = (await res.json()) as {
        ok?: boolean
        data?: AnalysisResultData
        error?: string
      }
      if (!res.ok || !json.ok || !json.data) {
        setError(json.error || 'Analysis failed.')
        setResult(null)
        return
      }
      setResult(json.data)
      setRecFilter('all')
      onAnalysisReady?.({ input, mode })
      window.dispatchEvent(
        new CustomEvent('analysis-ready', { detail: { input, mode } }),
      )
    } catch {
      setError('Network error while running analysis.')
      setResult(null)
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopy = () => {
    if (!result || !navigator.clipboard) return
    const summaryText = `${result.summary} Recommendations: ${result.recommendations.join(' ')}`
    navigator.clipboard.writeText(summaryText).catch(() => {})
    tracker.track('export_copied', { format: 'text' })
    void tracker.flush()
    setCopied(true)
    emitToast({
      title: 'Summary copied',
      description: 'Readiness summary and recommendations copied to clipboard.',
      tone: 'success',
    })
    window.setTimeout(() => setCopied(false), 1800)
  }

  const recommendationRows = useMemo<RecommendationRow[]>(() => {
    if (!result) return []
    return result.recommendations.map((text, idx) => ({
      id: `rec-${idx}`,
      index: idx + 1,
      category: classifyRecommendation(text),
      text,
    }))
  }, [result])

  const filteredRows = useMemo(() => {
    if (recFilter === 'all') return recommendationRows
    return recommendationRows.filter((r) => r.category === recFilter)
  }, [recFilter, recommendationRows])

  const gridColumns = useMemo<DataGridColumn<RecommendationRow>[]>(
    () => [
      {
        key: 'index',
        header: '#',
        widthClass: 'w-10',
        cell: (row) => (
          <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
            {String(row.index).padStart(2, '0')}
          </span>
        ),
      },
      {
        key: 'category',
        header: 'Signal',
        widthClass: 'w-28',
        cell: (row) => (
          <Badge variant="secondary" className="uppercase">
            {row.category}
          </Badge>
        ),
      },
      {
        key: 'text',
        header: 'Recommendation',
        cell: (row) => <span className="text-xs leading-relaxed text-zinc-800">{row.text}</span>,
      },
    ],
    [],
  )

  const scoreTone =
    !result
      ? 'secondary'
      : result.score >= 80
        ? 'success'
        : result.score >= 60
          ? 'warning'
          : 'destructive'

  const scoreLabel =
    !result
      ? 'Idle'
      : result.score >= 80
        ? 'Ready'
        : result.score >= 60
          ? 'Needs Polish'
          : 'Early Draft'

  return (
    <section id="workbench" aria-labelledby="workbench-heading" className="mt-5">
      <StudioFrame>
        <StudioTopBar
          left={
            <>
              <span
                className="inline-block h-2 w-2 rounded-full bg-emerald-500"
                aria-hidden="true"
              />
              <h2
                id="workbench-heading"
                className="m-0 text-xs font-semibold tracking-wider text-zinc-700 uppercase"
              >
                Readiness Workbench
              </h2>
              <span className="hidden text-xs text-zinc-400 sm:inline">·</span>
              <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
                Deterministic Edge Analyzer
              </span>
            </>
          }
          right={
            <>
              {!input && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="min-h-[36px] sm:min-h-0"
                  onClick={() => setInput(SAMPLE_DRAFT)}
                >
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  Load sample
                </Button>
              )}
              <SegmentedTabs
                ariaLabel="Analysis depth"
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'quick', label: 'Quick' },
                  { value: 'detailed', label: 'Detailed' },
                ]}
              />
            </>
          }
        />

        <StudioSplitBody>
          <SplitPaneLeft>
            <form
              id="tool-form"
              action="/api/tool/analyze"
              method="post"
              data-track="tool_started"
              onSubmit={handleSubmit}
              className="flex flex-1 flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="tool-input"
                  className="text-xs font-semibold tracking-wide text-zinc-700 uppercase"
                >
                  Source Draft
                </label>
                <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                  {liveWordCount} words · {input.length} chars
                </span>
              </div>

              <Textarea
                id="tool-input"
                name="input"
                rows={10}
                required
                minLength={3}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Paste your article draft, landing copy, or documentation snippet..."
                className="min-h-[220px] flex-1 resize-y font-mono text-[13px]"
              />

              {/* Preserves native #tool-mode DOM contract synchronized with SegmentedTabs */}
              <select
                id="tool-mode"
                name="mode"
                aria-label="Analysis mode"
                value={mode}
                onChange={(e) => setMode(e.target.value === 'detailed' ? 'detailed' : 'quick')}
                className="sr-only"
                tabIndex={-1}
              >
                <option value="quick">Quick Analysis</option>
                <option value="detailed">Detailed Analysis</option>
              </select>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={submitting} data-track="tool_started">
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    {submitting ? 'Analyzing…' : 'Analyze Now'}
                  </Button>

                  {input.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-[36px] sm:min-h-0"
                      onClick={() => {
                        setInput('')
                        setError(null)
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      Clear
                    </Button>
                  )}
                </div>

                <span className="font-mono text-[11px] text-zinc-400">
                  Zero login · No draft stored
                </span>
              </div>
            </form>
          </SplitPaneLeft>

          <SplitPaneRight>
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold tracking-wide text-zinc-700 uppercase">
                Structured Diagnostics
              </span>
              {result && (
                <Button
                  type="button"
                  id="copy-result-btn"
                  variant="outline"
                  size="xs"
                  className="min-h-[36px] sm:min-h-0"
                  data-track="export_copied"
                  onClick={handleCopy}
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copied ? 'Copied' : 'Copy Summary'}
                </Button>
              )}
            </div>

            <ResultSpacer
              id="analysis-result"
              minHeight="280px"
              label="Analysis report output"
              className="flex flex-1 flex-col border-zinc-200/90 bg-white p-4 sm:p-5"
            >
              {submitting ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-8 text-center">
                  <p className="m-0 text-sm font-medium text-zinc-900">Analyzing draft…</p>
                  <p className="m-0 font-mono text-xs text-zinc-400">
                    Evaluating headings, references, and word depth
                  </p>
                </div>
              ) : error ? (
                <div
                  role="alert"
                  className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800"
                >
                  {error}
                </div>
              ) : result ? (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3.5">
                    <div className="flex items-baseline gap-2.5">
                      <h3 className="m-0 text-2xl font-bold tracking-tight text-zinc-950 tabular-nums">
                        Score: {Number(result.score)}/100
                      </h3>
                      <Badge variant={scoreTone}>{scoreLabel}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-zinc-500 tabular-nums">
                      <span>{result.word_count} words</span>
                      <span className="text-zinc-300">/</span>
                      <span className="uppercase">{mode}</span>
                      <span className="text-zinc-300">/</span>
                      <span>{result.recommendations.length} checks</span>
                    </div>
                  </div>

                  <p className="m-0 text-sm leading-relaxed text-zinc-700">{result.summary}</p>

                  <DataGrid
                    columns={gridColumns}
                    rows={filteredRows}
                    rowKey={(row) => row.id}
                    filters={[
                      { value: 'all', label: 'All', count: recommendationRows.length },
                      {
                        value: 'structure',
                        label: 'Structure',
                        count: recommendationRows.filter((r) => r.category === 'structure').length,
                      },
                      {
                        value: 'evidence',
                        label: 'Evidence',
                        count: recommendationRows.filter((r) => r.category === 'evidence').length,
                      },
                      {
                        value: 'depth',
                        label: 'Depth',
                        count: recommendationRows.filter((r) => r.category === 'depth').length,
                      },
                    ]}
                    activeFilter={recFilter}
                    onFilterChange={setRecFilter}
                    caption="Prioritized readiness recommendations"
                    maxHeightClass="max-h-[240px]"
                    emptyTitle="No checks in this category"
                    emptyDescription="Select All to review every recommendation from this run."
                  />

                  {nextWorkflowSteps && nextWorkflowSteps.length > 0 && (
                    <NextWorkflowStep
                      steps={nextWorkflowSteps}
                      allowedOrigins={allowedHandoffOrigins}
                      context={{
                        fromToolId: toolId,
                        score: result.score,
                        issuesCount: result.recommendations.length,
                        inputs: {
                          mode,
                          draft: input.slice(0, 200),
                        },
                      }}
                    />
                  )}
                </div>
              ) : (
                <div className="flex flex-1 flex-col justify-between gap-6">
                  <div>
                    <p className="m-0 text-sm font-semibold text-zinc-900">
                      Ready to score your draft
                    </p>
                    <p className="mt-1 mb-0 text-xs leading-relaxed text-zinc-500">
                      Your readiness score, word count, and prioritized recommendations will appear
                      here immediately after submission.
                    </p>
                  </div>

                  <dl className="m-0 grid grid-cols-1 gap-2.5 border-t border-zinc-100 pt-4 sm:grid-cols-3">
                    <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2.5">
                      <dt className="font-mono text-[11px] font-semibold text-zinc-500 uppercase">
                        01 · Depth
                      </dt>
                      <dd className="m-0 mt-1 text-xs text-zinc-700">
                        +20 pts at 30 words, +10 pts at 80 words
                      </dd>
                    </div>
                    <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2.5">
                      <dt className="font-mono text-[11px] font-semibold text-zinc-500 uppercase">
                        02 · Hierarchy
                      </dt>
                      <dd className="m-0 mt-1 text-xs text-zinc-700">
                        +10 pts for clear Markdown or HTML headings
                      </dd>
                    </div>
                    <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2.5">
                      <dt className="font-mono text-[11px] font-semibold text-zinc-500 uppercase">
                        03 · Citations
                      </dt>
                      <dd className="m-0 mt-1 text-xs text-zinc-700">
                        +10 pts for primary source reference links
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </ResultSpacer>
          </SplitPaneRight>
        </StudioSplitBody>

        <StudioStatusBar
          left={
            <>
              <span>MODE: {mode.toUpperCase()}</span>
              <span>WORDS: {result ? result.word_count : liveWordCount}</span>
              {result && <span>SCORE: {Number(result.score)}/100</span>}
            </>
          }
          right={
            <>
              {result && <span>OP: {result.operation_id}</span>}
              <span className="hidden sm:inline">⌘K Palette</span>
            </>
          }
        />
      </StudioFrame>
    </section>
  )
}
