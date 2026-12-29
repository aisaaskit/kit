/**
 * Production-grade React 19 + TypeScript + Tailwind CSS Agent Protocol v2 UI generators
 * scaffolded by `aisaas project add agent` (and refreshed via `aisaas project add agent --update-ui`).
 *
 * Zero Astro, zero inline scripts (strict CSP `script-src 'self'` compliant), zero XSS
 * (`dangerouslySetInnerHTML` is never used — Markdown + GFM tables render as React nodes).
 */

const BT = '`'
const DL = '$'

export function renderAgentChatTsxSource(): string {
  return String.raw`import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Check,
  Download,
  FileText,
  FolderOpen,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  X,
} from 'lucide-react'

const VISITOR_STORAGE_KEY = 'aisaas_visitor_id'
const LEGACY_VISITOR_STORAGE_KEY = 'aisaasVisitor'
const SESSION_STORAGE_PREFIX = 'aisaas_agent_session:'
const MAX_OUTPUT_LINES = 200

export interface AgentChatProps {
  id?: string
  heading?: string
  chatEndpoint?: string
  approveEndpoint?: string
  sessionEndpoint?: string
  filesEndpoint?: string
  acceptFiles?: string
  sessionId?: string
  placeholder?: string
  outputsTitle?: string
  suggestions?: readonly string[]
}

interface AttachmentRef {
  id: string
  name: string
  path: string
  size: number
  status: 'uploading' | 'ready' | 'error'
  error?: string
}

interface ToolCallState {
  id: string
  name: string
  args: Record<string, unknown>
  status:
    | 'args'
    | 'ready'
    | 'awaiting-approval'
    | 'running'
    | 'done'
    | 'error'
    | 'declined'
    | 'cancelled'
  outputLines: string[]
  durationMs?: number
  error?: string
}

interface PendingApproval {
  approvalId: string
  toolCallId?: string
  toolName: string
  risk?: 'low' | 'medium' | 'high'
  reason?: string
  args: Record<string, unknown>
}

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  attachments?: Array<{ name: string; path: string }>
  tools?: ToolCallState[]
  error?: string
  stopped?: boolean
}

interface SessionSummary {
  id: string
  title?: string
  updated_at?: string
}

interface OutputFileEntry {
  path: string
  name: string
  size?: number
  isNew?: boolean
}

type AgentPhase = 'idle' | 'thinking' | 'tool' | 'approval' | 'error' | 'stopped'

export interface AgentCancelOutcome {
  phase: AgentPhase
  label: string
  markStopped: boolean
}

export function resolveAgentCancelOutcome(input: {
  ok: boolean
  httpStatus?: number
  status?: string
  networkError?: boolean
  timedOut?: boolean
  streamFinishedNaturally?: boolean
}): AgentCancelOutcome {
  if (input.streamFinishedNaturally && input.status !== 'cancelled') {
    return { phase: 'idle', label: 'Run had already finished', markStopped: false }
  }
  if (input.timedOut) {
    return {
      phase: 'stopped',
      label: 'Stop request timed out - run status unknown',
      markStopped: false,
    }
  }
  if (input.networkError) {
    return {
      phase: 'stopped',
      label: 'Could not reach the server - run status unknown',
      markStopped: false,
    }
  }
  if (!input.ok) {
    const label =
      input.httpStatus === 404
        ? 'Run not found on the server - status unknown'
        : ${BT}Stop failed (HTTP ${DL}{input.httpStatus ?? 'error'}) - run status unknown${BT}
    return { phase: 'stopped', label, markStopped: false }
  }
  if (input.status === 'cancelled') {
    return { phase: 'stopped', label: 'Stopped', markStopped: true }
  }
  if (input.status === 'cancelling' || input.status === 'cancel_requested') {
    return {
      phase: 'stopped',
      label: 'Stop requested - not yet confirmed by the server',
      markStopped: false,
    }
  }
  if (input.status === 'already_finished') {
    return { phase: 'idle', label: 'Run had already finished', markStopped: false }
  }
  if (input.status === 'disconnected') {
    return {
      phase: 'stopped',
      label: 'Connection lost - the run was interrupted',
      markStopped: false,
    }
  }
  if (input.status === 'failed') {
    return { phase: 'error', label: 'Run ended with an error', markStopped: false }
  }
  return { phase: 'stopped', label: 'Run status unknown', markStopped: false }
}

export function createAgentCancelFlightGuard() {
  let inFlight = false
  let token = 0
  return {
    isInFlight: () => inFlight,
    tryEnter: (): number | null => {
      if (inFlight) return null
      inFlight = true
      token += 1
      return token
    },
    finish: (enteredToken: number): boolean => {
      if (token !== enteredToken) return false
      inFlight = false
      return true
    },
    reset: (): void => {
      token += 1
      inFlight = false
    },
  }
}

export function shouldApplyAgentCancelOutcome(params: {
  requestedRunId: string | null
  currentRunId: string | null
  requestedAssistantId: string | null
  currentAssistantId: string | null
}): boolean {
  if (params.currentAssistantId !== params.requestedAssistantId) {
    return false
  }
  if (
    params.requestedRunId !== null &&
    params.currentRunId !== null &&
    params.currentRunId !== params.requestedRunId
  ) {
    return false
  }
  return true
}

const DEFAULT_CANCEL_TIMEOUT_MS = 10_000

export async function requestAgentRunCancel(params: {
  chatEndpoint: string
  runId: string | null
  sessionId: string
  headers: Record<string, string>
  fetchImpl?: typeof fetch
  wasNaturallyFinished?: () => boolean
  timeoutMs?: number
}): Promise<AgentCancelOutcome> {
  if (!params.runId) {
    if (params.wasNaturallyFinished?.()) {
      return { phase: 'idle', label: 'Run had already finished', markStopped: false }
    }
    return {
      phase: 'stopped',
      label: 'Stopped locally - server run status unknown',
      markStopped: false,
    }
  }
  const cancelUrl = ${BT}${DL}{params.chatEndpoint.replace(/\/chat$/, '')}/runs/${DL}{encodeURIComponent(params.runId)}/cancel${BT}
  const doFetch = params.fetchImpl ?? fetch
  const timeoutMs =
    typeof params.timeoutMs === 'number' && params.timeoutMs >= 0
      ? params.timeoutMs
      : DEFAULT_CANCEL_TIMEOUT_MS
  const timeoutController = new AbortController()
  let timedOut = false
  const timeoutId =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          timeoutController.abort()
        }, timeoutMs)
      : null
  try {
    const res = await doFetch(cancelUrl, {
      method: 'POST',
      headers: params.headers,
      credentials: 'same-origin',
      signal: timeoutController.signal,
      body: JSON.stringify({ sessionId: params.sessionId }),
    })
    const data = (await res.json().catch(() => ({}))) as { status?: string }
    return resolveAgentCancelOutcome({
      ok: res.ok,
      httpStatus: res.status,
      status: typeof data.status === 'string' ? data.status : undefined,
      streamFinishedNaturally: params.wasNaturallyFinished?.(),
    })
  } catch {
    return resolveAgentCancelOutcome({
      ok: false,
      networkError: true,
      timedOut,
      streamFinishedNaturally: params.wasNaturallyFinished?.(),
    })
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId)
  }
}

function getOrCreateVisitorId(): string {
  try {
    const existing =
      window.localStorage.getItem(VISITOR_STORAGE_KEY) ||
      window.localStorage.getItem(LEGACY_VISITOR_STORAGE_KEY)
    if (existing) return existing
    const created = 'v_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    window.localStorage.setItem(VISITOR_STORAGE_KEY, created)
    return created
  } catch {
    return 'v_' + Math.random().toString(36).slice(2, 14)
  }
}

function buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Visitor-Id': getOrCreateVisitorId(),
    ...extra,
  }
  try {
    const sp = new URLSearchParams(window.location.search)
    if (sp.get('utm_source') === 'qa' || sp.get('internal') === '1') {
      window.sessionStorage?.setItem('aisaas_qa', '1')
    }
    if (window.sessionStorage?.getItem('aisaas_qa') === '1') {
      headers['X-AISaaS-QA'] = '1'
    }
  } catch {
    // ignore
  }
  return headers
}

export function summarizeToolArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args || {})
  if (entries.length === 0) return ''
  return entries
    .slice(0, 3)
    .map(([k, v]) => {
      const raw = typeof v === 'string' ? v : JSON.stringify(v)
      const short = raw && raw.length > 48 ? raw.slice(0, 45) + '…' : raw
      return ${BT}${DL}{k}=${DL}{short}${BT}
    })
    .join(', ')
}

function formatBytes(size?: number): string {
  if (typeof size !== 'number' || !Number.isFinite(size)) return ''
  if (size < 1024) return ${BT}${DL}{size} B${BT}
  if (size < 1024 * 1024) return ${BT}${DL}{(size / 1024).toFixed(1)} KB${BT}
  return ${BT}${DL}{(size / (1024 * 1024)).toFixed(1)} MB${BT}
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = []
  const re = /(${BT}[^${BT}]+${BT}|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('${BT}') && token.endsWith('${BT}')) {
      tokens.push(
        <code
          key={key++}
          className="rounded bg-slate-100 px-1 py-0.5 font-mono text-xs text-slate-900"
        >
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push(<strong key={key++}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('[')) {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token)
      if (m) {
        tokens.push(
          <a
            key={key++}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-700 underline hover:text-blue-900"
          >
            {m[1]}
          </a>,
        )
      } else {
        tokens.push(token)
      }
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex))
  }
  return tokens
}

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableRow(line)
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))
}

function MarkdownView({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    if (line.trimStart().startsWith('${BT}${BT}${BT}')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i]!.trimStart().startsWith('${BT}${BT}${BT}')) {
        codeLines.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        <pre
          key={key++}
          className="my-2 overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-xs text-slate-100"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const header = parseTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim().length > 0) {
        rows.push(parseTableRow(lines[i]!))
        i++
      }
      blocks.push(
        <div key={key++} className="agent-table-wrap my-2 overflow-x-auto rounded-lg border border-slate-200">
          <table className="agent-table w-full border-collapse text-left text-xs">
            <thead className="bg-slate-50">
              <tr>
                {header.map((cell, ci) => (
                  <th key={ci} className="border-b border-slate-200 px-3 py-2 font-semibold text-slate-800">
                    {renderInlineMarkdown(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri} className="border-b border-slate-100 last:border-b-0">
                  {header.map((_, ci) => (
                    <td key={ci} className="px-3 py-2 text-slate-700">
                      {renderInlineMarkdown(row[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line)
    if (headingMatch) {
      blocks.push(
        <p key={key++} className="mt-3 mb-1 font-semibold text-slate-900">
          {renderInlineMarkdown(headingMatch[2]!)}
        </p>,
      )
      i++
      continue
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''))
        i++
      }
      blocks.push(
        <ul key={key++} className="my-1.5 list-disc space-y-1 pl-5">
          {items.map((item, li) => (
            <li key={li}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      )
      continue
    }

    // Paragraph
    const paraLines: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !lines[i]!.trimStart().startsWith('${BT}${BT}${BT}') &&
      !/^(#{1,4})\s+/.test(lines[i]!) &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!)
      i++
    }
    blocks.push(
      <p key={key++} className="my-1.5 whitespace-pre-wrap">
        {renderInlineMarkdown(paraLines.join('\n'))}
      </p>,
    )
  }

  return <div className="agent-md text-sm leading-relaxed text-slate-800">{blocks}</div>
}

export function AgentChat({
  id = 'agent-chat',
  heading = 'AI Agent Assistant',
  chatEndpoint = '/api/agent/chat',
  approveEndpoint = '/api/agent/approve',
  sessionEndpoint = '/api/agent/sessions',
  filesEndpoint = '/api/agent/files',
  acceptFiles = '.csv,.txt,.md,.json,.pdf,.png,.jpg,.jpeg',
  sessionId: initialSessionId = '',
  placeholder = 'Ask the agent to analyze files, run workspace tools, or draft a plan...',
  outputsTitle = 'Output files',
  suggestions = [
    'Summarize the workspace files and key metrics',
    'Draft an action plan with pros and cons in a table',
  ],
}: AgentChatProps) {
  const storageKey = SESSION_STORAGE_PREFIX + id
  const [initialSession] = useState<{ id: string; persisted: boolean }>(() => {
    if (initialSessionId) return { id: initialSessionId, persisted: true }
    try {
      const querySession = new URLSearchParams(window.location.search).get('sessionId')?.trim()
      if (querySession) return { id: querySession, persisted: true }
      const stored =
        window.localStorage.getItem(storageKey) ||
        window.sessionStorage?.getItem(storageKey)
      if (stored) return { id: stored, persisted: true }
    } catch {
      // ignore storage/URL errors
    }
    return { id: crypto.randomUUID(), persisted: false }
  })
  const [sessionId, setSessionId] = useState<string>(initialSession.id)
  const persistedSessionsRef = useRef<Set<string>>(
    new Set(initialSession.persisted ? [initialSession.id] : []),
  )
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [validationError, setValidationError] = useState<string | null>(null)
  const [attachments, setAttachments] = useState<AttachmentRef[]>([])
  const [outputFiles, setOutputFiles] = useState<OutputFileEntry[]>([])
  const [outputsOpen, setOutputsOpen] = useState(false)
  const [phase, setPhase] = useState<AgentPhase>('idle')
  const [statusLabel, setStatusLabel] = useState('Ready')
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null)
  const [editingApprovalArgs, setEditingApprovalArgs] = useState(false)
  const [approvalArgsText, setApprovalArgsText] = useState('')
  const [approvalError, setApprovalError] = useState('')
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [editingMessageText, setEditingMessageText] = useState('')
  const [activeRunId, setActiveRunId] = useState<string | null>(null)
  const [isStopping, setIsStopping] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const activeRunIdRef = useRef<string | null>(null)
  const activeAssistantIdRef = useRef<string | null>(null)
  const naturalFinishRunIdRef = useRef<string | null>(null)
  const lastEventIdRef = useRef<string | null>(null)
  const cancelGuardRef = useRef(createAgentCancelFlightGuard())
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)

  const markSessionPersisted = useCallback(
    (sid: string) => {
      persistedSessionsRef.current.add(sid)
      try {
        window.localStorage.setItem(storageKey, sid)
      } catch {
        // ignore
      }
    },
    [storageKey],
  )

  useEffect(() => {
    if (!persistedSessionsRef.current.has(sessionId)) return
    try {
      window.localStorage.setItem(storageKey, sessionId)
    } catch {
      // ignore
    }
  }, [sessionId, storageKey])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, pendingApproval])

  const rotateStaleSession = useCallback(
    (opts?: { preserveMessages?: boolean }): string => {
      const nextId = crypto.randomUUID()
      try {
        window.localStorage.removeItem(storageKey)
      } catch {
        // ignore
      }
      if (opts?.preserveMessages) {
        markSessionPersisted(nextId)
      } else {
        setMessages([])
        setPendingApproval(null)
      }
      setSessionId(nextId)
      return nextId
    },
    [markSessionPersisted, storageKey],
  )

  const loadSessions = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetch(sessionEndpoint, {
          headers: buildHeaders(),
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
        })
        if (!res.ok || signal?.aborted) return
        const data = (await res.json()) as {
          sessions?: Array<{
            id?: string
            sessionId?: string
            title?: string
            updated_at?: string
            updatedAt?: string
          }>
        }
        if (!signal?.aborted && Array.isArray(data.sessions)) {
          const normalized = data.sessions
            .map((s) => ({
              id: s.sessionId || s.id || '',
              title: s.title,
              updated_at: s.updatedAt || s.updated_at,
            }))
            .filter((s) => s.id.length > 0)
          for (const s of normalized) {
            persistedSessionsRef.current.add(s.id)
          }
          setSessions(normalized)
        }
      } catch {
        // ignore offline / aborted
      }
    },
    [sessionEndpoint],
  )

  const loadOutputFiles = useCallback(
    async (_sid?: string, signal?: AbortSignal) => {
      try {
        const res = await fetch(${BT}${DL}{filesEndpoint}?dir=outputs${BT}, {
          headers: buildHeaders(),
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
        })
        if (!res.ok || signal?.aborted) return
        const data = (await res.json()) as { files?: OutputFileEntry[] }
        if (!signal?.aborted && Array.isArray(data.files)) {
          setOutputFiles(data.files)
        }
      } catch {
        // ignore
      }
    },
    [filesEndpoint],
  )

  const loadSessionHistory = useCallback(
    async (sid: string, signal?: AbortSignal) => {
      try {
        const res = await fetch(${BT}${DL}{sessionEndpoint}/${DL}{encodeURIComponent(sid)}${BT}, {
          headers: buildHeaders(),
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
        })
        if (signal?.aborted) return
        if (res.status === 403 || res.status === 401) {
          rotateStaleSession()
          return
        }
        if (!res.ok) {
          if (res.status === 404) {
            persistedSessionsRef.current.delete(sid)
            try {
              if (window.localStorage.getItem(storageKey) === sid) {
                window.localStorage.removeItem(storageKey)
              }
            } catch {
              // ignore
            }
          }
          setMessages([])
          return
        }
        const data = (await res.json()) as {
          messages?: Array<{ role?: string; content?: string }>
          session?: { messages?: Array<{ role?: string; content?: string }> }
        }
        const rawMessages = data.session?.messages ?? data.messages
        if (!signal?.aborted && Array.isArray(rawMessages)) {
          setMessages(
            rawMessages
              .filter((m) => m.role === 'user' || m.role === 'assistant')
              .map((m, idx) => ({
                id: ${BT}hist-${DL}{idx}-${DL}{sid}${BT},
                role: m.role as 'user' | 'assistant',
                content: typeof m.content === 'string' ? m.content : '',
              })),
          )
        }
      } catch {
        // ignore
      }
    },
    [rotateStaleSession, sessionEndpoint, storageKey],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadSessions(controller.signal)
    if (persistedSessionsRef.current.has(sessionId)) {
      void loadSessionHistory(sessionId, controller.signal)
      void loadOutputFiles(sessionId, controller.signal)
    } else {
      setMessages([])
      setOutputFiles([])
    }
    return () => {
      controller.abort()
    }
  }, [sessionId, loadSessions, loadSessionHistory, loadOutputFiles])

  const MAX_RECONNECT_ATTEMPTS = 3

  const consumeSseStream = useCallback(
    async (
      response: Response,
      assistantId: string,
      sid: string,
      controller: AbortController,
      reconnectAttempt = 0,
    ) => {
      if (!response.body) {
        const disconnectMsg = 'Stream disconnected before completion'
        activeRunIdRef.current = null
        setActiveRunId(null)
        setPhase('error')
        setStatusLabel(disconnectMsg)
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, error: disconnectMsg } : m)),
        )
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentEvent = ''
      let currentData: string[] = []
      let currentEventId: string | null = null
      let sawTerminal = false
      let sawApproval = false
      let discoveredRunId: string | null = null

      const applyEvent = (eventType: string, payload: Record<string, unknown>) => {
        const runIdVal =
          (typeof payload.runId === 'string' && payload.runId) ||
          (typeof payload.operationId === 'string' && payload.operationId) ||
          ''
        if (runIdVal) {
          discoveredRunId = runIdVal
          activeRunIdRef.current = runIdVal
          setActiveRunId(runIdVal)
        }

        if (
          eventType === 'text_delta' ||
          eventType === 'text.delta' ||
          eventType === 'text-delta' ||
          eventType === 'token'
        ) {
          const delta =
            (typeof payload.text === 'string' && payload.text) ||
            (typeof payload.delta === 'string' && payload.delta) ||
            (typeof payload.content === 'string' && payload.content) ||
            ''
          if (delta) {
            setPhase('thinking')
            setStatusLabel('Streaming response…')
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + delta } : m,
              ),
            )
          }
          return
        }

        if (
          eventType === 'tool_execution_start' ||
          eventType === 'tool_input_available' ||
          eventType === 'tool.start' ||
          eventType === 'tool_call'
        ) {
          const nestedTc =
            payload.toolCall && typeof payload.toolCall === 'object'
              ? (payload.toolCall as Record<string, unknown>)
              : null
          const toolId = String(
            payload.toolCallId || nestedTc?.id || payload.id || crypto.randomUUID(),
          )
          const toolName = String(
            payload.toolName || nestedTc?.name || payload.name || 'tool',
          )
          const rawArgs = payload.args ?? nestedTc?.arguments
          const args =
            rawArgs && typeof rawArgs === 'object'
              ? (rawArgs as Record<string, unknown>)
              : {}
          setPhase('tool')
          setStatusLabel(${BT}Running ${DL}{toolName}…${BT})
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              const existing = m.tools ?? []
              const idx = existing.findIndex((t) => t.id === toolId)
              const nextTool: ToolCallState = {
                id: toolId,
                name: toolName,
                args,
                status: 'running',
                outputLines: idx >= 0 ? existing[idx]!.outputLines : [],
              }
              return {
                ...m,
                tools:
                  idx === -1
                    ? [...existing, nextTool]
                    : existing.map((t, ti) => (ti === idx ? { ...t, ...nextTool } : t)),
              }
            }),
          )
          return
        }

        if (
          eventType === 'tool_output_delta' ||
          eventType === 'tool.output' ||
          eventType === 'tool.stdout' ||
          eventType === 'tool.stderr'
        ) {
          const toolId = String(payload.toolCallId || payload.id || '')
          const line = String(payload.chunk ?? payload.text ?? payload.line ?? '')
          if (!toolId || !line) return
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              return {
                ...m,
                tools: (m.tools ?? []).map((t) =>
                  t.id === toolId
                    ? {
                        ...t,
                        outputLines: [...t.outputLines, line].slice(-MAX_OUTPUT_LINES),
                      }
                    : t,
                ),
              }
            }),
          )
          return
        }

        if (eventType === 'tool_execution_end' || eventType === 'tool.result' || eventType === 'tool.end') {
          const toolId = String(payload.toolCallId || payload.id || '')
          const isErr = payload.isError === true || payload.ok === false || Boolean(payload.error)
          const declined = payload.declined === true
          const cancelled = payload.cancelled === true
          const durationMs =
            typeof payload.durationMs === 'number' ? payload.durationMs : undefined
          const msgContent =
            payload.message &&
            typeof payload.message === 'object' &&
            typeof (payload.message as { content?: unknown }).content === 'string'
              ? (payload.message as { content: string }).content
              : ''
          const outputText =
            typeof payload.output === 'string'
              ? payload.output
              : payload.result !== undefined
                ? JSON.stringify(payload.result, null, 2)
                : msgContent
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              return {
                ...m,
                tools: (m.tools ?? []).map((t) =>
                  t.id === toolId
                    ? {
                        ...t,
                        status: declined
                          ? 'declined'
                          : cancelled
                            ? 'cancelled'
                            : isErr
                              ? 'error'
                              : 'done',
                        durationMs,
                        error: typeof payload.error === 'string' ? payload.error : undefined,
                        outputLines: outputText
                          ? [...t.outputLines, ...outputText.split('\n')].slice(-MAX_OUTPUT_LINES)
                          : t.outputLines,
                      }
                    : t,
                ),
              }
            }),
          )
          void loadOutputFiles(sid)
          return
        }

        if (
          eventType === 'tool_approval_requested' ||
          eventType === 'approval.required' ||
          eventType === 'approval_required'
        ) {
          const firstPending =
            Array.isArray(payload.pendingToolCalls) && payload.pendingToolCalls.length > 0
              ? (payload.pendingToolCalls[0] as Record<string, unknown>)
              : null
          const toolCallId = String(
            payload.toolCallId || firstPending?.id || payload.approvalId || payload.id || '',
          )
          if (!toolCallId) return
          const toolName = String(
            payload.toolName || firstPending?.name || payload.tool || 'tool',
          )
          const rawArgs = payload.args ?? firstPending?.arguments
          const args =
            rawArgs && typeof rawArgs === 'object'
              ? (rawArgs as Record<string, unknown>)
              : {}
          const risk =
            payload.risk === 'high' || payload.risk === 'low' || payload.risk === 'medium'
              ? payload.risk
              : 'medium'
          sawApproval = true
          setPhase('approval')
          setStatusLabel(${BT}Approval needed for ${DL}{toolName}${BT})
          setPendingApproval({
            approvalId: toolCallId,
            toolCallId,
            toolName,
            risk,
            reason: typeof payload.reason === 'string' ? payload.reason : undefined,
            args,
          })
          setApprovalArgsText(JSON.stringify(args, null, 2))
          setEditingApprovalArgs(false)
          setApprovalError('')
          return
        }

        if (
          eventType === 'file_created' ||
          eventType === 'file.created' ||
          eventType === 'artifact.created'
        ) {
          const path = String(payload.path || payload.name || '')
          if (path) {
            setOutputFiles((prev) => {
              if (prev.some((f) => f.path === path)) return prev
              return [
                {
                  path,
                  name: path.split('/').pop() || path,
                  size: typeof payload.size === 'number' ? payload.size : undefined,
                  isNew: true,
                },
                ...prev,
              ]
            })
          }
          return
        }

        if (eventType === 'error') {
          sawTerminal = true
          const errMsg = String(payload.message || payload.error || 'Agent run failed')
          activeRunIdRef.current = null
          setActiveRunId(null)
          setPhase('error')
          setStatusLabel(errMsg)
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, error: errMsg } : m)),
          )
          return
        }

        if (
          eventType === 'run_complete' ||
          eventType === 'run_end' ||
          eventType === 'done' ||
          eventType === 'run.completed' ||
          eventType === 'run.finished'
        ) {
          sawTerminal = true
          const nestedResult =
            payload.result && typeof payload.result === 'object'
              ? (payload.result as Record<string, unknown>)
              : null
          const finalText =
            (typeof nestedResult?.text === 'string' && nestedResult.text) ||
            (typeof payload.text === 'string' && payload.text) ||
            ''
          if (finalText) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId && !m.content ? { ...m, content: finalText } : m,
              ),
            )
          }
          const awaitingApproval =
            payload.stopReason === 'awaiting_approval' ||
            nestedResult?.stopReason === 'awaiting_approval'
          const cancelledRun =
            payload.cancelled === true ||
            payload.stopReason === 'cancelled' ||
            nestedResult?.cancelled === true ||
            nestedResult?.stopReason === 'cancelled'
          if (cancelledRun) {
            setPhase('stopped')
            setStatusLabel('Stopped')
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, stopped: true } : m)),
            )
          } else if (!awaitingApproval) {
            naturalFinishRunIdRef.current = discoveredRunId ?? '__done__'
            setPhase('idle')
            setStatusLabel('Ready')
          }
          activeRunIdRef.current = null
          setActiveRunId(null)
          void loadSessions()
          void loadOutputFiles(sid)
        }
      }

      const flushFrame = () => {
        if (currentData.length === 0) {
          currentEvent = ''
          return
        }
        const raw = currentData.join('\n')
        currentData = []
        if (currentEventId) lastEventIdRef.current = currentEventId
        if (raw === '[DONE]') {
          sawTerminal = true
          naturalFinishRunIdRef.current = discoveredRunId ?? '__done__'
          activeRunIdRef.current = null
          setPhase('idle')
          setStatusLabel('Ready')
          setActiveRunId(null)
          return
        }
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          const evType =
            currentEvent || (typeof parsed.type === 'string' ? parsed.type : 'text.delta')
          applyEvent(evType, parsed)
        } catch {
          applyEvent(currentEvent || 'text.delta', { delta: raw })
        }
        currentEvent = ''
      }

      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const parts = buffer.split(/\r?\n/)
          buffer = parts.pop() ?? ''
          for (const line of parts) {
            if (line === '') {
              flushFrame()
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim()
            } else if (line.startsWith('data:')) {
              currentData.push(line.slice(5).trimStart())
            } else if (line.startsWith('id:')) {
              currentEventId = line.slice(3).trim()
            }
          }
        }
        flushFrame()

        // Protocol v2 Last-Event-ID reconnect with bounded retry + exponential backoff;
        // if the stream terminates without a terminal frame and cannot be resumed, ALWAYS exit busy state.
        if (!sawTerminal && !controller.signal.aborted) {
          if (discoveredRunId && lastEventIdRef.current && reconnectAttempt < MAX_RECONNECT_ATTEMPTS) {
            const backoffMs = 500 * Math.pow(2, reconnectAttempt)
            await new Promise<void>((resolveDelay) => {
              const timer = setTimeout(resolveDelay, backoffMs)
              controller.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer)
                  resolveDelay()
                },
                { once: true },
              )
            })
            if (controller.signal.aborted) return
            const reconnectUrl = ${BT}${DL}{chatEndpoint.replace(/\/chat$/, '')}/runs/${DL}{encodeURIComponent(discoveredRunId)}/events${BT}
            const reconnectRes = await fetch(reconnectUrl, {
              headers: buildHeaders({
                Accept: 'text/event-stream',
                'Last-Event-ID': lastEventIdRef.current,
              }),
              signal: controller.signal,
              credentials: 'same-origin',
            })
            if (reconnectRes.ok && reconnectRes.body) {
              await consumeSseStream(
                reconnectRes,
                assistantId,
                sid,
                controller,
                reconnectAttempt + 1,
              )
              return
            }
          }
          activeRunIdRef.current = null
          setActiveRunId(null)
          if (!sawApproval) {
            const disconnectMsg = 'Stream disconnected before completion'
            setPhase('error')
            setStatusLabel(disconnectMsg)
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, error: disconnectMsg } : m)),
            )
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          // Aborted locally (Stop or a new message): handleStop/sendMessage own both the status
          // label and message stopped flag based on server confirmation — never assume Stopped.
        } else {
          const msg = err instanceof Error ? err.message : 'Stream disconnected'
          activeRunIdRef.current = null
          setActiveRunId(null)
          setPhase('error')
          setStatusLabel(msg)
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, error: msg } : m)),
          )
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
        }
        if (sawTerminal) {
          activeRunIdRef.current = null
          setActiveRunId(null)
        }
      }
    },
    [chatEndpoint, loadOutputFiles, loadSessions],
  )

  const sendMessage = useCallback(
    async (promptText: string, opts?: { truncateBeforeIndex?: number }) => {
      const trimmed = promptText.trim()
      if (!trimmed || phase === 'thinking' || phase === 'tool') return

      const readyAttachments = attachments
        .filter((a) => a.status === 'ready')
        .map((a) => ({ name: a.name, path: a.path }))

      const userMsg: ChatMessage = {
        id: 'u-' + crypto.randomUUID(),
        role: 'user',
        content: trimmed,
        attachments: readyAttachments.length > 0 ? readyAttachments : undefined,
      }
      const assistantId = 'a-' + crypto.randomUUID()
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        tools: [],
      }

      setMessages((prev) => {
        const base =
          typeof opts?.truncateBeforeIndex === 'number'
            ? prev.slice(0, opts.truncateBeforeIndex)
            : prev
        return [...base, userMsg, assistantMsg]
      })
      setInput('')
      setValidationError(null)
      setAttachments([])
      setPendingApproval(null)
      setPhase('thinking')
      setStatusLabel('Thinking…')
      cancelGuardRef.current.reset()
      setIsStopping(false)
      activeRunIdRef.current = null
      setActiveRunId(null)
      activeAssistantIdRef.current = assistantId
      naturalFinishRunIdRef.current = null
      lastEventIdRef.current = null
      markSessionPersisted(sessionId)

      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      try {
        let activeSid = sessionId
        const postChat = (sidToUse: string) =>
          fetch(chatEndpoint, {
            method: 'POST',
            headers: buildHeaders({
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
            }),
            credentials: 'same-origin',
            signal: controller.signal,
            body: JSON.stringify({
              sessionId: sidToUse,
              prompt: trimmed,
              attachments: readyAttachments,
              stream: true,
            }),
          })
        let res = await postChat(activeSid)
        if (res.status === 403) {
          activeSid = rotateStaleSession({ preserveMessages: true })
          res = await postChat(activeSid)
        }
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            error?: string
            message?: string
          }
          throw new Error(
            errBody.message || errBody.error || ${BT}Request failed (HTTP ${DL}{res.status})${BT},
          )
        }
        const contentType = res.headers.get('content-type') || ''
        if (contentType.includes('text/event-stream')) {
          await consumeSseStream(res, assistantId, activeSid, controller)
        } else {
          const json = (await res.json()) as { text?: string; message?: string; reply?: string }
          const text = json.text || json.reply || json.message || ''
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: text } : m)),
          )
          setPhase('idle')
          setStatusLabel('Ready')
          void loadSessions()
          void loadOutputFiles(activeSid)
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : 'Request failed'
          setPhase('error')
          setStatusLabel(msg)
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, error: msg } : m)),
          )
        }
      }
    },
    [
      attachments,
      chatEndpoint,
      consumeSseStream,
      loadOutputFiles,
      loadSessions,
      markSessionPersisted,
      phase,
      rotateStaleSession,
      sessionId,
    ],
  )

  const handleStop = useCallback(async () => {
    const stopToken = cancelGuardRef.current.tryEnter()
    if (stopToken === null) return
    setIsStopping(true)
    const controller = abortRef.current
    const runId = activeRunIdRef.current ?? activeRunId
    const targetAssistantId = activeAssistantIdRef.current
    setStatusLabel('Stopping…')
    try {
      // Ask the server to cancel while the stream is still open, then show what it confirmed.
      const outcome = await requestAgentRunCancel({
        chatEndpoint,
        runId,
        sessionId,
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        wasNaturallyFinished: () =>
          Boolean(
            naturalFinishRunIdRef.current &&
              (!runId ||
                naturalFinishRunIdRef.current === runId ||
                naturalFinishRunIdRef.current === '__done__'),
          ),
      })
      if (
        !shouldApplyAgentCancelOutcome({
          requestedRunId: runId,
          currentRunId: activeRunIdRef.current,
          requestedAssistantId: targetAssistantId,
          currentAssistantId: activeAssistantIdRef.current,
        })
      ) {
        return
      }
      controller?.abort()
      activeRunIdRef.current = null
      setActiveRunId(null)
      setPhase(outcome.phase)
      setStatusLabel(outcome.label)
      if (outcome.markStopped && targetAssistantId) {
        setMessages((prev) =>
          prev.map((m) => (m.id === targetAssistantId ? { ...m, stopped: true } : m)),
        )
      }
    } finally {
      if (cancelGuardRef.current.finish(stopToken)) {
        setIsStopping(false)
      }
    }
  }, [activeRunId, chatEndpoint, sessionId])

  const handleApprovalDecision = useCallback(
    async (decision: 'approve' | 'always_allow' | 'deny') => {
      if (!pendingApproval) return
      let overrideArgs: Record<string, unknown> | undefined
      if (decision !== 'deny' && editingApprovalArgs) {
        try {
          const parsed = JSON.parse(approvalArgsText) as unknown
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            setApprovalError('Edited arguments must be a valid JSON object.')
            return
          }
          overrideArgs = parsed as Record<string, unknown>
        } catch {
          setApprovalError('Invalid JSON syntax in edited arguments.')
          return
        }
      }
      setApprovalError('')
      const approvalSnapshot = pendingApproval
      const lastMessage = messages[messages.length - 1]
      const hasAssistantTail = lastMessage?.role === 'assistant'
      const assistantId = hasAssistantTail ? lastMessage.id : 'a-' + crypto.randomUUID()
      if (!hasAssistantTail) {
        setMessages((prev) => [
          ...prev,
          { id: assistantId, role: 'assistant', content: '', tools: [] },
        ])
      }
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      cancelGuardRef.current.reset()
      setIsStopping(false)
      activeRunIdRef.current = null
      setActiveRunId(null)
      activeAssistantIdRef.current = assistantId
      naturalFinishRunIdRef.current = null
      setPhase('thinking')
      setStatusLabel(decision === 'deny' ? 'Denied tool call…' : 'Resuming run…')
      setPendingApproval(null)

      try {
        const decisionKey = approvalSnapshot.toolCallId || approvalSnapshot.approvalId
        const res = await fetch(approveEndpoint, {
          method: 'POST',
          headers: buildHeaders({
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          }),
          credentials: 'same-origin',
          signal: controller.signal,
          body: JSON.stringify({
            sessionId,
            stream: true,
            decisions: {
              [decisionKey]: {
                approved: decision !== 'deny',
                scope: decision === 'always_allow' ? 'session' : 'once',
                ...(overrideArgs ? { editedArgs: overrideArgs } : {}),
              },
            },
          }),
        })
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            message?: string
            error?: string
          }
          throw new Error(
            errBody.message ||
              errBody.error ||
              ${BT}Approval request failed (HTTP ${DL}{res.status})${BT},
          )
        }
        if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
          await consumeSseStream(res, assistantId, sessionId, controller)
        } else {
          setPhase('idle')
          setStatusLabel('Ready')
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : 'Approval failed'
          setPendingApproval(approvalSnapshot)
          setApprovalError(msg)
          setPhase('error')
          setStatusLabel(msg)
        }
      }
    },
    [
      approvalArgsText,
      approveEndpoint,
      consumeSseStream,
      editingApprovalArgs,
      messages,
      pendingApproval,
      sessionId,
    ],
  )

  const handleDownloadFile = useCallback(
    async (file: OutputFileEntry) => {
      try {
        const downloadUrl = ${BT}${DL}{filesEndpoint}/download?path=${DL}{encodeURIComponent(file.path)}&sessionId=${DL}{encodeURIComponent(sessionId)}${BT}
        const res = await fetch(downloadUrl, {
          headers: buildHeaders(),
          credentials: 'same-origin',
        })
        if (!res.ok) {
          setStatusLabel(${BT}Download failed (HTTP ${DL}{res.status})${BT})
          return
        }
        const blob = await res.blob()
        const blobUrl = URL.createObjectURL(blob)
        try {
          const anchor = document.createElement('a')
          anchor.href = blobUrl
          anchor.download = file.name
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
        } finally {
          URL.revokeObjectURL(blobUrl)
        }
      } catch (err) {
        setStatusLabel(err instanceof Error ? err.message : 'Download failed')
      }
    },
    [filesEndpoint, sessionId],
  )

  const handleFileUpload = async (ev: ChangeEvent<HTMLInputElement>) => {
    const fileList = ev.target.files
    if (!fileList || fileList.length === 0) return
    const files = Array.from(fileList)
    ev.target.value = ''

    for (const file of files) {
      const chipId = crypto.randomUUID()
      setAttachments((prev) => [
        ...prev,
        { id: chipId, name: file.name, path: file.name, size: file.size, status: 'uploading' },
      ])
      try {
        const form = new FormData()
        form.append('file', file, file.name)
        form.append('sessionId', sessionId)
        const res = await fetch(filesEndpoint, {
          method: 'POST',
          headers: buildHeaders(),
          credentials: 'same-origin',
          body: form,
        })
        const json = (await res.json().catch(() => ({}))) as {
          files?: Array<{ path?: string }>
          path?: string
          file?: { path?: string }
          error?: string
          message?: string
        }
        if (!res.ok) {
          throw new Error(
            json.message || json.error || ${BT}Upload failed (HTTP ${DL}{res.status})${BT},
          )
        }
        const uploadedPath = json.files?.[0]?.path || json.path || json.file?.path || file.name
        markSessionPersisted(sessionId)
        setAttachments((prev) =>
          prev.map((a) => (a.id === chipId ? { ...a, path: uploadedPath, status: 'ready' } : a)),
        )
        void loadOutputFiles(sessionId)
      } catch (err) {
        setAttachments((prev) =>
          prev.map((a) =>
            a.id === chipId
              ? { ...a, status: 'error', error: err instanceof Error ? err.message : 'Upload failed' }
              : a,
          ),
        )
      }
    }
  }

  const handleNewSession = () => {
    abortRef.current?.abort()
    cancelGuardRef.current.reset()
    setIsStopping(false)
    activeRunIdRef.current = null
    activeAssistantIdRef.current = null
    naturalFinishRunIdRef.current = null
    lastEventIdRef.current = null
    const nextId = crypto.randomUUID()
    try {
      window.localStorage.removeItem(storageKey)
    } catch {
      // ignore
    }
    setActiveRunId(null)
    setSessionId(nextId)
    setMessages([])
    setOutputFiles([])
    setPendingApproval(null)
    setEditingApprovalArgs(false)
    setApprovalError('')
    setValidationError(null)
    setPhase('idle')
    setStatusLabel('Ready')
  }

  const handleDeleteSession = async (sid: string) => {
    persistedSessionsRef.current.delete(sid)
    await fetch(${BT}${DL}{sessionEndpoint}/${DL}{encodeURIComponent(sid)}${BT}, {
      method: 'DELETE',
      headers: buildHeaders(),
      credentials: 'same-origin',
    }).catch(() => {})
    if (sid === sessionId) {
      handleNewSession()
    }
    void loadSessions()
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!input.trim()) {
      setValidationError('Please enter a message before sending.')
      textareaRef.current?.focus()
      return
    }
    setValidationError(null)
    void sendMessage(input)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (!input.trim()) {
        setValidationError('Please enter a message before sending.')
        return
      }
      setValidationError(null)
      void sendMessage(input)
    }
  }

  const isBusy = phase === 'thinking' || phase === 'tool'

  const sessionOptions = useMemo(() => {
    const hasCurrent = sessions.some((s) => s.id === sessionId)
    return hasCurrent
      ? sessions
      : [{ id: sessionId, title: 'Current conversation' }, ...sessions]
  }, [sessions, sessionId])

  return (
    <section
      id={id}
      data-agent-chat="true"
      data-agent-phase={phase}
      data-chat-endpoint={chatEndpoint}
      data-approve-endpoint={approveEndpoint}
      data-session-endpoint={sessionEndpoint}
      data-files-endpoint={filesEndpoint}
      aria-labelledby={${BT}${DL}{id}-heading${BT}}
      className="agent-chat flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/80 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span
            className={
              phase === 'thinking' || phase === 'tool'
                ? 'h-2.5 w-2.5 rounded-full bg-blue-600 animate-pulse'
                : phase === 'approval'
                  ? 'h-2.5 w-2.5 rounded-full bg-amber-500'
                  : phase === 'error'
                    ? 'h-2.5 w-2.5 rounded-full bg-red-600'
                    : 'h-2.5 w-2.5 rounded-full bg-emerald-500'
            }
            aria-hidden="true"
          />
          <div>
            <h2 id={${BT}${DL}{id}-heading${BT}} className="m-0 text-base font-semibold text-slate-950">
              {heading}
            </h2>
            <p className="m-0 text-xs text-slate-500" role="status" aria-live="polite">
              {statusLabel}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            data-agent-sessions
            aria-label="Conversation history"
            value={sessionId}
            onChange={(e) => setSessionId(e.target.value)}
            className="max-w-[200px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800"
          >
            {sessionOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title || ${BT}Session ${DL}{s.id.slice(0, 8)}${BT}}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleNewSession}
            title="New conversation"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New
          </button>

          <button
            type="button"
            onClick={() => void handleDeleteSession(sessionId)}
            title="Delete current conversation"
            className="inline-flex items-center rounded-lg border border-slate-300 bg-white p-1.5 text-slate-600 hover:bg-red-50 hover:text-red-700 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setOutputsOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{outputsTitle}</span>
            {outputFiles.length > 0 && (
              <span className="rounded-full bg-blue-100 px-1.5 py-0.2 text-[11px] font-bold text-blue-800">
                {outputFiles.length}
              </span>
            )}
          </button>
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-12">
        <div className={outputsOpen ? 'lg:col-span-8 flex flex-col' : 'lg:col-span-12 flex flex-col'}>
          <div
            className="min-h-[360px] max-h-[540px] space-y-4 overflow-y-auto p-4"
            aria-label="Conversation messages"
          >
            {messages.length === 0 ? (
              <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-5">
                <p className="m-0 text-sm text-slate-600">
                  Start a conversation or attach a workspace file to analyze.
                </p>
                <div className="flex flex-wrap gap-2">
                  {suggestions.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => void sendMessage(s)}
                      className="rounded-full border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-blue-500 hover:text-blue-700 cursor-pointer"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => (
                <div
                  key={msg.id}
                  className={
                    msg.role === 'user'
                      ? 'ml-auto max-w-[85%] rounded-2xl bg-blue-700 px-4 py-3 text-sm text-white'
                      : 'mr-auto max-w-[95%] rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-900'
                  }
                >
                  {editingMessageId === msg.id ? (
                    <div className="space-y-2">
                      <textarea
                        rows={2}
                        value={editingMessageText}
                        onChange={(e) => setEditingMessageText(e.target.value)}
                        className="w-full rounded-lg border border-blue-300 bg-white p-2 text-sm text-slate-900"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const updated = editingMessageText
                            setEditingMessageId(null)
                            void sendMessage(updated, { truncateBeforeIndex: idx })
                          }}
                          className="rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-blue-800 cursor-pointer"
                        >
                          Save &amp; Resend
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingMessageId(null)}
                          className="rounded-md border border-blue-400 px-2.5 py-1 text-xs font-semibold text-white cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : msg.role === 'user' ? (
                    <>
                      <p className="m-0 whitespace-pre-wrap">{msg.content}</p>
                      {msg.attachments && msg.attachments.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {msg.attachments.map((att) => (
                            <span
                              key={att.path}
                              className="inline-flex items-center gap-1 rounded-md bg-blue-800/70 px-2 py-0.5 text-xs"
                            >
                              <FileText className="h-3 w-3" aria-hidden="true" />
                              {att.name}
                            </span>
                          ))}
                        </div>
                      )}
                      {!isBusy && (
                        <div className="mt-1.5 flex justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMessageId(msg.id)
                              setEditingMessageText(msg.content)
                            }}
                            className="inline-flex items-center gap-1 text-[11px] text-blue-100 hover:text-white cursor-pointer bg-transparent border-0 p-0"
                          >
                            <Pencil className="h-3 w-3" aria-hidden="true" /> Edit
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="space-y-2.5">
                      {msg.tools && msg.tools.length > 0 && (
                        <div className="space-y-2">
                          {msg.tools.map((tool) => (
                            <details
                              key={tool.id}
                              data-status={tool.status}
                              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                            >
                              <summary className="flex cursor-pointer items-center justify-between gap-2 font-semibold text-slate-800">
                                <span className="truncate">
                                  {tool.name}
                                  {summarizeToolArgs(tool.args)
                                    ? ${BT} (${DL}{summarizeToolArgs(tool.args)})${BT}
                                    : ''}
                                </span>
                                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                                  {tool.status}
                                  {typeof tool.durationMs === 'number' ? ${BT} · ${DL}{tool.durationMs}ms${BT} : ''}
                                </span>
                              </summary>
                              {tool.outputLines.length > 0 && (
                                <pre className="mt-2 max-h-40 overflow-auto rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">
                                  {tool.outputLines.join('\n')}
                                </pre>
                              )}
                              {tool.error && (
                                <p className="mt-1 mb-0 text-red-700">{tool.error}</p>
                              )}
                            </details>
                          ))}
                        </div>
                      )}

                      {msg.content ? (
                        <MarkdownView text={msg.content} />
                      ) : isBusy && idx === messages.length - 1 ? (
                        <p className="m-0 text-xs text-slate-500">Generating…</p>
                      ) : null}

                      {msg.stopped && (
                        <p className="m-0 text-xs font-medium text-amber-700">Generation stopped.</p>
                      )}
                      {msg.error && (
                        <p className="m-0 text-xs font-medium text-red-700" role="alert">
                          {msg.error}
                        </p>
                      )}

                      {!isBusy && idx > 0 && messages[idx - 1]?.role === 'user' && (
                        <div className="flex gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() =>
                              void sendMessage(messages[idx - 1]!.content, {
                                truncateBeforeIndex: idx - 1,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                          >
                            <RefreshCw className="h-3 w-3" aria-hidden="true" />
                            Regenerate
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}

            {pendingApproval && (
              <div
                data-agent-approval
                className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm"
              >
                <div className="mb-2 flex items-center gap-2 font-semibold text-amber-950">
                  <ShieldAlert className="h-4 w-4 text-amber-700" aria-hidden="true" />
                  <span>Approval required: {pendingApproval.toolName}</span>
                  {pendingApproval.risk && (
                    <span className="rounded-full bg-amber-200/80 px-2 py-0.5 text-xs uppercase">
                      {pendingApproval.risk}
                    </span>
                  )}
                </div>
                {pendingApproval.reason && (
                  <p className="m-0 mb-2 text-xs text-amber-900">{pendingApproval.reason}</p>
                )}

                {editingApprovalArgs ? (
                  <div className="mb-3 space-y-1.5">
                    <textarea
                      rows={5}
                      value={approvalArgsText}
                      onChange={(e) => setApprovalArgsText(e.target.value)}
                      className="w-full rounded-lg border border-amber-300 bg-white p-2 font-mono text-xs text-slate-900"
                    />
                    {approvalError && (
                      <p className="m-0 text-xs font-medium text-red-700">{approvalError}</p>
                    )}
                  </div>
                ) : (
                  <pre className="mb-3 overflow-x-auto rounded-lg bg-white/90 p-2.5 font-mono text-xs text-slate-800 border border-amber-200">
                    {JSON.stringify(pendingApproval.args, null, 2)}
                  </pre>
                )}

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleApprovalDecision('approve')}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 cursor-pointer"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" /> Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleApprovalDecision('always_allow')}
                    className="rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs font-semibold text-blue-800 hover:bg-blue-50 cursor-pointer"
                  >
                    Always Allow
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingApprovalArgs((v) => !v)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {editingApprovalArgs ? 'Preview Args' : 'Edit Args'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleApprovalDecision('deny')}
                    className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 cursor-pointer"
                  >
                    Deny
                  </button>
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          <form
            onSubmit={handleSubmit}
            className="border-t border-slate-200 bg-white p-3 space-y-2.5"
          >
            {attachments.length > 0 && (
              <div data-agent-attachments className="flex flex-wrap gap-2">
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    data-state={att.status}
                    className={
                      att.status === 'error'
                        ? 'inline-flex items-center gap-1.5 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-xs text-red-700'
                        : 'inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700'
                    }
                  >
                    <FileText className="h-3 w-3" aria-hidden="true" />
                    <span className="max-w-[160px] truncate">{att.name}</span>
                    {att.status === 'uploading' && <span className="text-slate-400">…</span>}
                    <button
                      type="button"
                      aria-label={${BT}Remove ${DL}{att.name}${BT}}
                      onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                      className="border-0 bg-transparent p-0 text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={2}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                if (validationError) setValidationError(null)
              }}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              disabled={isBusy}
              aria-invalid={Boolean(validationError)}
              aria-describedby={validationError ? ${BT}${DL}{id}-validation-error${BT} : undefined}
              className="min-h-[54px] w-full resize-y rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />

            {validationError && (
              <p
                id={${BT}${DL}{id}-validation-error${BT}}
                role="alert"
                data-validation-error="true"
                data-agent-validation-error="true"
                className="m-0 text-xs font-medium text-red-700"
              >
                {validationError}
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  data-agent-file-input
                  type="file"
                  multiple
                  accept={acceptFiles}
                  onChange={handleFileUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                >
                  <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
                  Attach file
                </button>
              </div>

              <div className="agent-chat__actions-right ml-auto flex items-center gap-2">
                {isBusy ? (
                  <button
                    type="button"
                    data-agent-stop
                    disabled={isStopping}
                    onClick={() => void handleStop()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    {isStopping ? 'Stopping…' : 'Stop'}
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    Send
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>

        {outputsOpen && (
          <aside className="border-t border-slate-200 bg-slate-50/70 p-4 lg:col-span-4 lg:border-t-0 lg:border-l">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="m-0 text-sm font-semibold text-slate-900">{outputsTitle}</h3>
              <button
                type="button"
                onClick={() => setOutputsOpen(false)}
                className="border-0 bg-transparent p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                aria-label="Close output files panel"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            {outputFiles.length === 0 ? (
              <p className="m-0 text-xs text-slate-500">No workspace output files yet.</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0">
                {outputFiles.map((file) => (
                  <li
                    key={file.path}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="m-0 truncate font-medium text-slate-900">{file.name}</p>
                      {typeof file.size === 'number' && (
                        <p className="m-0 text-[11px] text-slate-500">{formatBytes(file.size)}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDownloadFile(file)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 font-semibold text-blue-700 hover:bg-blue-50 cursor-pointer"
                    >
                      <Download className="h-3 w-3" aria-hidden="true" />
                      Save
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}
      </div>
    </section>
  )
}
`
}

export function renderCopilotPageTsxSource(): string {
  return String.raw`import { AgentChat } from '../components/AgentChat'

export function CopilotPage() {
  return (
    <article className="space-y-6">
      <header>
        <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-slate-950">
          AI Copilot
        </h1>
        <p className="m-0 text-slate-600">
          Stream answers, inspect tool calls, approve sensitive actions, and download generated workspace files.
        </p>
      </header>

      <AgentChat />
    </article>
  )
}
`
}
