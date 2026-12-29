# AISaaS Agent Protocol v2 (target @aisaaskit v0.2.22) — shared contract

All three workstreams (Kit runtime, sandbox-runner, CLI UI) MUST implement exactly this contract.
Backward compatibility: keep every existing event/field/endpoint working (old clients keep working).

## 1. SSE framing
Every frame: `id: <runId>:<seq>\nevent: <name>\ndata: <json>\n\n`
Every event JSON gains `runId: string`, `seq: number` (monotonic from 1 per run), `ts: string` (ISO).
`runId` = existing run id (emitted in `run_start`).

## 2. New / extended SSE events (existing events unchanged unless listed)
- `tool_input_available` `{ toolCallId, toolName, args }` — once args fully parsed, before approval/execution.
- `tool_approval_requested` `{ toolCallId, toolName, args, risk: 'low'|'medium'|'high', reason?: string, sessionAllowable: boolean }` — one per pending call. Existing aggregate `approval_required` still emitted after them.
- `tool_execution_start` (existing) — unchanged.
- `tool_output_delta` `{ toolCallId, stream: 'stdout'|'stderr', chunk: string }` — streamed while a sandbox command runs; server throttles (flush every ~100ms or 4KB); total per call capped by maxOutputBytes.
- `tool_execution_end` (existing) adds optional `{ exitCode?: number, timedOut?: boolean, cancelled?: boolean, durationMs?: number, declined?: boolean, declineReason?: string }`.
- `file_created` `{ path, name, mimeType, size, toolCallId?, downloadUrl }` — emitted after a sandbox tool call when new/changed files appear under `outputs/` (diff before/after) in the sandbox or workspace fs. `downloadUrl` = `<basePath>/files/download?path=<urlencoded path>`.
- `usage` `{ step, tokensIn, tokensOut, costUsd, totalCostUsd }` — once per model step.

## 3. Approval API (extended)
`POST <basePath>/approve`
```json
{ "sessionId": "...",
  "decisions": { "<toolCallId>": { "approved": true, "scope": "once"|"session", "reason": "...", "editedArgs": { } } } }
```
- Legacy body `{ sessionId, approvals: { id: { approved, reason? } } }` MUST still work.
- `editedArgs`: replaces args; re-validated against the tool input schema (400 `INVALID_EDITED_ARGS` on failure) and re-evaluated by requireApproval; audited in session meta (`approvalAudit[]`: toolCallId, actorKey, argsHash, decision, scope, editedArgs?, reason?, at).
- `scope: 'session'`: stores rule `{ toolName }` in `session.meta.approvalRules`; subsequent calls of that tool in the same session auto-approve (emit `tool_input_available` then execute, no approval event) — EXCEPT when risk is 'high' (never session-allowable; reject scope with 400 `SESSION_SCOPE_NOT_ALLOWED`), or when an untrusted uploaded file was read earlier in the same step (prompt-injection guard → force ask).
- Decline: tool result is `{ declined: true, reason }`; emit `tool_execution_end` with `declined: true, declineReason`.
- `requireApproval` option may now return `boolean | { required: boolean, risk?: 'low'|'medium'|'high', reason?: string }`. Default risk for `bash_exec` = 'medium', for any write/delete fs tool = 'medium', for read tools = 'low'.

## 4. Files API (extended)
- `POST <basePath>/files` — unchanged contract. Additionally allow binary types: png, jpg, jpeg, webp, gif, pdf, xlsx, xls, docx, zip (stored as bytes; binary files are written to workspace/sandbox but only metadata is injected into prompt).
- `GET <basePath>/files?dir=uploads|outputs` → `{ ok: true, files: [{ path, name, size, mimeType, updatedAt, source: 'upload'|'generated' }] }` (actor-scoped; lists workspace fs, and sandbox fs `outputs/` when sandbox configured).
- `GET <basePath>/files/download?path=<path>` → bytes; actor-scoped; path via normalizeWorkspacePath (400 on traversal); headers `Content-Disposition: attachment; filename="<name>"`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`; never inline HTML/SVG (force `application/octet-stream` for html/svg/js).
- System prompt hint (SDK default): "Write any files meant for the user to /workspace/outputs/."

## 5. Sessions API
- `GET <basePath>/sessions` → `{ ok: true, sessions: [{ sessionId, title, updatedAt, messageCount }] }` (actor-scoped via store.listByActor; title = first user message truncated to 60 chars).

## 5b. Run cancellation API
`POST <basePath>/runs/:runId/cancel` with body `{ "sessionId": "..." }` (recommended).
- Runs are tracked per handler set, keyed by actor + run ID. Servers MUST create the handler set once per isolate/process and pass request-bound state (router credentials, tools, actor, workspace, session store) as per-request runtime overrides — never store a request's credentials or actor on the shared handler set. Otherwise a cancel sent as a separate request cannot reach the live run.
- Another actor gets 403 `RUN_FORBIDDEN` with no run status or session data; a `sessionId` that does not match the tracked run gets 404 and the run is untouched.
- The server aborts the run and waits (bounded, `cancelWaitMs`, default 5000 ms) for the loop to stop before answering:

| HTTP | `status` | `cancelled` | `confirmed` | Meaning |
|---|---|---|---|---|
| 200 | `cancelled` | true | true | Run stopped because of this (or an earlier) cancel; repeat calls return the same body. |
| 202 | `cancelling` | false | false | Abort sent but the run had not stopped within the wait; poll again. |
| 202 | `cancel_requested` | false | false | Run is not tracked by this instance; the cancel flag was stored in the session store for the owning instance (`crossIsolate: true`). Not confirmed. |
| 200 | `already_finished` | false | — | Run ended on its own (including when it finished before the cancel took effect). |
| 200 | `disconnected` | false | — | The client stream dropped without a cancel request and the run was interrupted. |
| 200 | `failed` / `unknown` | false | — | Run ended with an error / end state could not be determined. |
| 404 | — | — | — | Run not found for this actor (and no session record). |

- Clients MUST send the cancel before closing their own stream and MUST derive the stop label from this response; only `cancelled` may be shown as "Stopped". Network errors and 404 mean the run status is unknown.

## 6. Sandbox adapter (kit) + sandbox-runner
- `SandboxAdapter.execStream?(command, { cwd?, env?, timeoutMs?, stdin?, signal?, onStdout?(chunk), onStderr?(chunk) }): Promise<SandboxExecResult>`.
- HTTP adapter: `POST <base>/sandboxes/:id/exec/stream` (and root-mode `POST /exec/stream` with `x-sandbox-id`) returning `text/event-stream` frames:
  - `event: stdout` `data: {"chunk":"..."}`
  - `event: stderr` `data: {"chunk":"..."}`
  - `event: exit` `data: {"exitCode":0,"durationMs":12,"timedOut":false,"cancelled":false}`
  Client abort (signal) closes the connection → runner kills the process group (cancelled:true).
  If the runner returns 404 for `/exec/stream`, adapter falls back to `/exec` and emits whole stdout/stderr once.
- `createSandboxTools` `bash_exec` uses `execStream` when available and forwards chunks to the agent loop so it emits `tool_output_delta`.
  (Mechanism: tool execute receives a context arg `{ toolCallId, signal, emit(event) }`; agent loop wires `emit` to SSE `tool_output_delta`.)
- Network policy: runner already supports `SANDBOX_DISABLE_NETWORK`; adapter/tool options add `network?: 'off'|'on'` documented (default off).

## 7. UI (vanilla JS, CSP-safe, zero inline scripts, textContent only for untrusted text)
Components inside `<section data-agent-chat>`:
- MessageList (role=log aria-live=polite): user/assistant bubbles; ToolCallCard rendered INLINE in the assistant turn (not a separate list).
- ToolCallCard: `<details class="agent-tool" data-tool-call-id>`; summary shows tool name + status pill (`args` → `ready` → `awaiting-approval` → `running` → `done` | `error` | `declined` | `cancelled`) + duration; body shows args `<pre>` (command for bash_exec), live output `<pre>` (keeps last 200 lines; stderr styled), exit code badge.
- ApprovalCard: embedded in the ToolCallCard while awaiting approval; risk color (low/medium/high); buttons: Approve, Always allow this session (hidden if !sessionAllowable), Deny (reveals reason textarea + confirm), Edit (JSON textarea; validates JSON before enabling submit → sends editedArgs). Per-call decisions sent via new `decisions` body; SSE continuation rendered.
- OutputFilesPanel: `[data-agent-outputs]`; populated from `file_created` + `GET /files?dir=outputs` on load; each row: name, size, Download link (downloadUrl). Desktop: side column; mobile (<720px): collapsible drawer.
- StatusBar: phase text (Thinking / Running tool / Waiting for approval / Done / Stopped / Error), step, running cost from `usage.totalCostUsd`.
- Composer: Enter = send, Shift+Enter = newline, Esc = stop; paste files (clipboardData.files) → upload; upload via XHR with progress % on chip; chip states uploading / ready / error(retry) / removable.
- Empty state: renders suggestion buttons from `data-suggestions` (JSON array of strings) on the section; click fills + sends.
- Error banner with Retry (re-send last prompt) for retryable errors.
- History: on load, if session id stored, `GET /sessions/:id` and replay messages (tool calls rendered as collapsed cards when present in history).
