import { EXIT_CODES } from '@aisaaskit/contracts'
import { getStringFlag } from '../../../core/argv.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import type { CommandRegistry } from '../../../core/registry.js'

export const MCP_PROTOCOL_VERSION = '2024-11-05'

export interface McpToolBinding {
  name: string
  commandPath: readonly string[]
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, { type: string; description: string; enum?: string[] }>
    required?: string[]
  }
  /** Optional positional argument extracted from tool arguments before flags. */
  positionalArg?: string
  /** Optional read-only flags always appended when invoking the underlying CLI command. */
  fixedFlags?: readonly string[]
}

/**
 * Curated read-only probe surface inspired by Makerkit MCP 2.0.
 * Mutating commands (project deploy push, project db migrate, project env set, etc.) are intentionally
 * excluded so coding agents keep human/A4 approval gates on CLI mutations.
 */
export const MCP_READONLY_TOOLS: readonly McpToolBinding[] = [
  {
    name: 'aisaas_schema',
    commandPath: ['schema'],
    description:
      'Progressive CLI contract discovery. Omit query for domain catalog, or pass a domain/resource/command path (e.g. "project graph" or "growth diagnose").',
    positionalArg: 'query',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional domain, resource, or full command path' },
        compact: { type: 'boolean', description: 'Return compact command spec without verbose descriptions' },
      },
    },
  },
  {
    name: 'aisaas_doctor',
    commandPath: ['doctor'],
    description:
      'Audit CLI, SDK version compliance, bundled skills, plugins, or contract parity for the workspace or a specific project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional linked project ID' },
        dir: { type: 'string', description: 'Optional local project directory' },
        scope: {
          type: 'string',
          description: 'Optional audit scope',
          enum: ['all', 'toolchain', 'sdk', 'skills', 'plugins', 'contract'],
        },
      },
    },
  },
  {
    name: 'aisaas_console_status',
    commandPath: ['console', 'status'],
    description: 'Inspect a self-hosted AISaaS Console directory for adapter readiness, domains, and D1 bindings.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Self-hosted Console directory' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
      },
    },
  },
  {
    name: 'aisaas_console_policy_show',
    commandPath: ['console', 'policy', 'show'],
    description: 'Inspect AISaaS Console global SDK & CLI dual-line version policy or multi-project compliance matrix.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        matrix: { type: 'boolean', description: 'Include multi-project compliance matrix' },
      },
    },
  },
  {
    name: 'aisaas_project_list',
    commandPath: ['project', 'list'],
    description: 'List all fleet projects, local repo bindings, SDK versions, and freeze status.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Target environment', enum: ['local', 'sandbox', 'production'] },
      },
    },
  },
  {
    name: 'aisaas_project_inspect',
    commandPath: ['project', 'inspect'],
    description: 'Inspect a project directory structure, capabilities, routes, bindings, and manifest.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
      },
    },
  },
  {
    name: 'aisaas_graph_export',
    commandPath: ['project', 'graph', 'export'],
    fixedFlags: ['--no-write'],
    description: 'Export the static AppGraph (pages, routes, APIs, tables, bindings, and events) for a project in memory without writing .aisaas/graph.json.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
      },
    },
  },
  {
    name: 'aisaas_graph_query',
    commandPath: ['project', 'graph', 'query'],
    description: 'Query a node in the AppGraph to inspect upstream/downstream blast radius before editing.',
    positionalArg: 'node_id',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: 'string', description: 'AppGraph node ID or route/table/event identifier' },
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
      },
      required: ['node_id'],
    },
  },
  {
    name: 'aisaas_env_check',
    commandPath: ['project', 'env', 'check'],
    description: 'Read-only environment isolation, wrangler bindings, and zero-client-secret verification.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
        env: { type: 'string', description: 'Target environment', enum: ['local', 'sandbox', 'production'] },
      },
      required: ['env'],
    },
  },
  {
    name: 'aisaas_db_status',
    commandPath: ['project', 'db', 'status'],
    description: 'Inspect local/remote D1 migration files and schema status without mutating the database.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
        env: { type: 'string', description: 'Target environment', enum: ['local', 'sandbox', 'production'] },
      },
    },
  },
  {
    name: 'aisaas_ai_routing_show',
    commandPath: ['console', 'ai', 'routing', 'show'],
    description: 'Inspect dynamic AI model routing configuration and resolved targets for a project environment.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
      },
    },
  },
  {
    name: 'aisaas_growth_audit',
    commandPath: ['growth', 'audit'],
    description: 'Run an 8-dimension cross-site portfolio health, traffic, SEO, and revenue audit.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        days: { type: 'number', description: 'Rolling window in days (default 7)' },
      },
    },
  },
  {
    name: 'aisaas_growth_diagnose',
    commandPath: ['growth', 'diagnose'],
    description: 'Run an 8-dimension single-project diagnosis with explicit blind-spot disclosure.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        days: { type: 'number', description: 'Rolling window in days (default 7)' },
      },
      required: ['project'],
    },
  },
  {
    name: 'aisaas_growth_economics',
    commandPath: ['growth', 'economics'],
    description: 'Inspect 4-layer unit economics (MRR, Gross, Net, Contribution Margin) and AI usage cost ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional linked project ID' },
        env: { type: 'string', description: 'Target environment', enum: ['local', 'sandbox', 'production'] },
        days: { type: 'number', description: 'Rolling window in days (default 7)' },
      },
    },
  },
  {
    name: 'aisaas_ops_ticket_list',
    commandPath: ['ops', 'ticket', 'list'],
    description: 'List open or dispatchable alerts and work orders from AISaaS Console.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project filter' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        dispatchable: { type: 'boolean', description: 'Filter to dispatchable items only' },
      },
    },
  },
  {
    name: 'aisaas_ops_inbox_triage',
    commandPath: ['ops', 'inbox', 'triage'],
    description:
      'Read-only triage of inbound project emails (Gmail CLI or JSON export) into customer support, directory status, SEO alerts, partnership leads, and noise.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        source: { type: 'string', description: 'Email source', enum: ['gmail', 'file'] },
        file: { type: 'string', description: 'JSON file path when source=file' },
        days: { type: 'number', description: 'Rolling lookback days for Gmail (default 14)' },
        max: { type: 'number', description: 'Max messages to scan (default 40)' },
      },
    },
  },
  {
    name: 'aisaas_discover_brief',
    commandPath: ['discover', 'brief'],
    description: 'Run zero-cost market discovery (autocomplete, SERP weakness, pain signals, domain availability, portfolio collision check).',
    inputSchema: {
      type: 'object',
      properties: {
        seed: { type: 'string', description: 'Primary seed keyword' },
        seeds: { type: 'string', description: 'Comma-separated seed keywords for batch ranking' },
        'site-type': { type: 'string', description: 'Target site archetype', enum: ['tool', 'ai_tool', 'game_portal'] },
      },
    },
  },
  {
    name: 'aisaas_growth_promote_kit',
    commandPath: ['growth', 'promote', 'kit'],
    description: 'Generate multi-channel creator launch kit (Directory card, X thread, Reddit post, Product Hunt, Newsletter) with standardized UTM links.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        dir: { type: 'string', description: 'Local project directory' },
        'site-url': { type: 'string', description: 'Optional site URL override' },
        campaign: { type: 'string', description: 'Optional UTM campaign slug' },
        channels: { type: 'string', description: 'Comma-separated channels: directory,x,reddit,producthunt,newsletter' },
      },
    },
  },
  {
    name: 'aisaas_growth_promote_radar',
    commandPath: ['growth', 'promote', 'radar'],
    description: 'Scan live Reddit, Hacker News, and GitHub discussions for high-intent help threads and draft A4-gated value-first replies with UTM links.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        query: { type: 'string', description: 'Problem or keyword query' },
        competitor: { type: 'string', description: 'Optional competitor name for switching-intent threads' },
        days: { type: 'number', description: 'Freshness boost window in days (default 14)' },
        limit: { type: 'number', description: 'Max ranked opportunities to return (default 10)' },
      },
    },
  },
  {
    name: 'aisaas_growth_promote_gap',
    commandPath: ['growth', 'promote', 'gap'],
    description: 'Diff tracked distribution assets against curated high-DR directories/stores/awesome-lists and optionally verify live backlinks.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        'site-type': { type: 'string', description: 'Site archetype override', enum: ['tool', 'ai_tool', 'game_portal'] },
        verify: { type: 'boolean', description: 'Check HTTP liveness of submitted listing URLs' },
      },
    },
  },
  {
    name: 'aisaas_growth_promote_roi',
    commandPath: ['growth', 'promote', 'roi'],
    description: 'Attribute visitors, conversions, revenue, and RPV across promotion channels and distribution assets.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Linked project ID' },
        env: { type: 'string', description: 'Target environment', enum: ['sandbox', 'production'] },
        days: { type: 'number', description: 'Rolling window in days (default 7)' },
      },
      required: ['project'],
    },
  },
]

const TOOL_BY_NAME = new Map<string, McpToolBinding>(
  MCP_READONLY_TOOLS.map((tool) => [tool.name, tool]),
)

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export type CliRunnerFn = (
  argv: readonly string[],
  opts?: { cwd?: string; pluginDirs?: string[]; disableTelemetry?: boolean },
) => Promise<{ exitCode: number; stdout: string; stderr: string; result: { envelope: unknown } }>

export function buildCliArgvForMcpTool(
  tool: McpToolBinding,
  rawArgs: Record<string, unknown> | undefined,
): string[] {
  const args = rawArgs ?? {}
  const argv: string[] = [...tool.commandPath]

  for (const [key, propSchema] of Object.entries(tool.inputSchema.properties)) {
    if (key === tool.positionalArg) continue
    const val = args[key]
    if (val === undefined || val === null) continue
    if (propSchema.type === 'boolean') {
      if (val === true) argv.push(`--${key}`)
    } else if (typeof val === 'string' && val.trim().length > 0) {
      argv.push(`--${key}=${val.trim()}`)
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      argv.push(`--${key}=${String(val)}`)
    }
  }

  if (tool.fixedFlags && tool.fixedFlags.length > 0) {
    argv.push(...tool.fixedFlags)
  }

  argv.push('--json')

  if (tool.positionalArg) {
    const posVal = args[tool.positionalArg]
    if (typeof posVal === 'string' && posVal.trim().length > 0) {
      const trimmed = posVal.trim()
      if (trimmed.startsWith('-')) {
        throw new CliExecutionError({
          code: 'INVALID_MCP_ARGUMENT',
          category: 'args',
          reason: `Argument "${tool.positionalArg}" must not start with "-".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      argv.push('--', trimmed)
    }
  }

  return argv
}

export async function handleMcpRpcMessage(
  msg: JsonRpcRequest,
  opts: {
    cwd: string
    pluginDirs?: string[]
    runCliFn: CliRunnerFn
  },
): Promise<JsonRpcResponse | null> {
  const id = msg.id ?? null

  // Notifications have no id and require no response
  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'aisaaskit-mcp',
          version: CLI_VERSION,
        },
      },
    }
  }

  if (msg.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_READONLY_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
    }
  }

  if (msg.method === 'tools/call') {
    const params = msg.params ?? {}
    const toolName = typeof params.name === 'string' ? params.name : ''
    const tool = TOOL_BY_NAME.get(toolName)
    if (!tool) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Unknown or disallowed MCP tool "${toolName}". Only read-only probe tools are exposed via aisaaskit mcp serve.`,
        },
      }
    }

    if (
      params.arguments !== undefined &&
      (params.arguments === null ||
        typeof params.arguments !== 'object' ||
        Array.isArray(params.arguments))
    ) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Invalid arguments for tool "${toolName}": expected a JSON object.`,
        },
      }
    }

    const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {}

    // Reject undeclared arguments and scalar type / enum mismatches before invoking CLI.
    const declaredProps = tool.inputSchema.properties ?? {}
    for (const [argKey, argVal] of Object.entries(toolArgs)) {
      const propSchema = declaredProps[argKey]
      if (!propSchema) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Unknown argument "${argKey}" for tool "${toolName}".`,
          },
        }
      }
      if (argVal === undefined || argVal === null) continue
      if (propSchema.type === 'boolean' && typeof argVal !== 'boolean') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Invalid argument "${argKey}" for tool "${toolName}": expected boolean.`,
          },
        }
      }
      if (propSchema.type === 'string' && typeof argVal !== 'string') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Invalid argument "${argKey}" for tool "${toolName}": expected string.`,
          },
        }
      }
      if (
        (propSchema.type === 'number' || propSchema.type === 'integer') &&
        (typeof argVal !== 'number' ||
          !Number.isFinite(argVal) ||
          (propSchema.type === 'integer' && !Number.isInteger(argVal)))
      ) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Invalid argument "${argKey}" for tool "${toolName}": expected ${propSchema.type}.`,
          },
        }
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(argVal as string)) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Invalid value "${String(argVal)}" for "${argKey}" on tool "${toolName}". Expected one of: ${propSchema.enum.join(', ')}.`,
          },
        }
      }
    }

    const required = tool.inputSchema.required ?? []
    for (const reqKey of required) {
      const val = toolArgs[reqKey]
      if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Missing required argument "${reqKey}" for tool "${toolName}".`,
          },
        }
      }
    }

    let argv: string[]
    try {
      argv = buildCliArgvForMcpTool(tool, toolArgs)
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
    const out = await opts.runCliFn(argv, {
      cwd: opts.cwd,
      pluginDirs: opts.pluginDirs,
      disableTelemetry: true,
    })

    const payloadText = out.stdout.trim() || JSON.stringify(out.result.envelope)
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: payloadText,
          },
        ],
        isError: out.exitCode !== EXIT_CODES.OK,
      },
    }
  }

  if (msg.id === undefined) {
    return null
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${msg.method}`,
    },
  }
}

const MAX_MCP_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_MCP_HEADER_BYTES = 64 * 1024

export async function runMcpStdioServer(opts: {
  cwd: string
  pluginDirs?: string[]
  runCliFn: CliRunnerFn
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
}): Promise<void> {
  const input = opts.stdin ?? process.stdin
  const output = opts.stdout ?? process.stdout
  const errOut = opts.stderr ?? process.stderr

  let buffer = Buffer.alloc(0)
  let useContentLengthFraming = false

  const writeResponse = (resp: JsonRpcResponse) => {
    const json = JSON.stringify(resp)
    if (useContentLengthFraming) {
      const len = Buffer.byteLength(json, 'utf8')
      output.write(`Content-Length: ${len}\r\n\r\n${json}`)
    } else {
      output.write(json + '\n')
    }
  }

  const processPayload = async (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${(err as Error)?.message ?? String(err)}`,
        },
      })
      return
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).method !== 'string'
    ) {
      const candidateId =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).id
          : undefined
      const safeId =
        typeof candidateId === 'string' || typeof candidateId === 'number' ? candidateId : null
      writeResponse({
        jsonrpc: '2.0',
        id: safeId,
        error: {
          code: -32600,
          message: 'Invalid Request: expected a JSON-RPC 2.0 object with a string method.',
        },
      })
      return
    }

    const rpcReq = parsed as JsonRpcRequest
    try {
      const resp = await handleMcpRpcMessage(rpcReq, {
        cwd: opts.cwd,
        pluginDirs: opts.pluginDirs,
        runCliFn: opts.runCliFn,
      })
      if (resp) writeResponse(resp)
    } catch (err) {
      errOut.write(`[aisaas-mcp] internal error: ${(err as Error)?.message ?? String(err)}\n`)
      if (rpcReq?.id !== undefined) {
        writeResponse({
          jsonrpc: '2.0',
          id: rpcReq.id ?? null,
          error: {
            code: -32603,
            message: (err as Error)?.message ?? 'Internal MCP server error',
          },
        })
      }
    }
  }

  const drainBuffer = async (): Promise<void> => {
    while (buffer.length > 0) {
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 256)).toString('utf8')
      const looksLikeHeaderFrame = /^[a-z0-9-]+\s*:/i.test(headPreview)
      if (looksLikeHeaderFrame) {
        const headerEnd = buffer.indexOf('\r\n\r\n')
        if (headerEnd === -1) {
          if (buffer.length > MAX_MCP_HEADER_BYTES) {
            buffer = Buffer.alloc(0)
            writeResponse({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'Invalid Request: header block exceeded maximum allowed size.',
              },
            })
          }
          return
        }
        const headerText = buffer.subarray(0, headerEnd).toString('utf8')
        const match = /^content-length:\s*(\d+)\s*$/im.exec(headerText)
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4)
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: 'Invalid Request: missing Content-Length header.',
            },
          })
          continue
        }
        useContentLengthFraming = true
        const contentLen = Number.parseInt(match[1], 10)
        if (!Number.isFinite(contentLen) || contentLen < 0 || contentLen > MAX_MCP_BUFFER_BYTES) {
          buffer = Buffer.alloc(0)
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `Invalid Request: Content-Length (${contentLen}) exceeds maximum 4 MiB limit.`,
            },
          })
          return
        }
        const totalNeeded = headerEnd + 4 + contentLen
        if (buffer.length < totalNeeded) return
        const body = buffer.subarray(headerEnd + 4, totalNeeded).toString('utf8')
        buffer = buffer.subarray(totalNeeded)
        await processPayload(body)
        continue
      }

      const nlIdx = buffer.indexOf('\n')
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8')
      buffer = buffer.subarray(nlIdx + 1)
      await processPayload(line)
    }
  }

  await new Promise<void>((resolvePromise) => {
    let chain = Promise.resolve()
    input.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      if (buffer.length + buf.length > MAX_MCP_BUFFER_BYTES) {
        buffer = Buffer.alloc(0)
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: 'Invalid Request: payload exceeded maximum 4 MiB buffer limit.',
          },
        })
        return
      }
      buffer = Buffer.concat([buffer, buf])
      chain = chain
        .then(() => drainBuffer())
        .catch((err) => {
          errOut.write(`[aisaas-mcp] stream error: ${(err as Error)?.message ?? String(err)}\n`)
        })
    })
    input.on('end', () => {
      chain = chain
        .then(async () => {
          if (buffer.length > 0) {
            const rest = buffer.toString('utf8')
            buffer = Buffer.alloc(0)
            await processPayload(rest)
          }
        })
        .catch((err) => {
          errOut.write(`[aisaas-mcp] shutdown error: ${(err as Error)?.message ?? String(err)}\n`)
        })
        .finally(() => {
          resolvePromise()
        })
    })
    input.on('error', () => {
      resolvePromise()
    })
  })
}

const SUPPORTED_MCP_CLIENTS = [
  'generic',
  'claude',
  'claude-code',
  'cursor',
  'codex',
  'antigravity',
  'windsurf',
] as const

function normalizeMcpClient(raw: string): string {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'claude-code') return 'claude'
  return normalized
}

export function buildMcpClientConfig(client: string): Record<string, unknown> {
  const canonicalClient = normalizeMcpClient(client)
  const entry = {
    command: 'aisaaskit',
    args: ['mcp', 'serve'],
  }
  switch (canonicalClient) {
    case 'claude':
      return {
        client: 'claude',
        install_command: 'claude mcp add aisaaskit -- aisaaskit mcp serve',
        config_path: '~/.claude.json (or project .mcp.json)',
        config: { mcpServers: { aisaaskit: entry } },
      }
    case 'cursor':
      return {
        client: 'cursor',
        config_path: '.cursor/mcp.json',
        config: { mcpServers: { aisaaskit: entry } },
      }
    case 'codex':
      return {
        client: 'codex',
        config_path: '~/.codex/config.toml',
        toml_snippet: '[mcp_servers.aisaaskit]\ncommand = "aisaaskit"\nargs = ["mcp", "serve"]\n',
        config: { mcpServers: { aisaaskit: entry } },
      }
    case 'antigravity':
      return {
        client: 'antigravity',
        config_path: '~/.gemini/antigravity/mcp_config.json',
        config: { mcpServers: { aisaaskit: entry } },
      }
    case 'windsurf':
      return {
        client: 'windsurf',
        config_path: '~/.codeium/windsurf/mcp_config.json',
        config: { mcpServers: { aisaaskit: entry } },
      }
    default:
      return {
        client: 'generic',
        config_path: '.mcp.json',
        config: { mcpServers: { aisaaskit: entry } },
      }
  }
}

export function registerMcpService(registry: CommandRegistry): void {
  registry.registerService('mcp', 'builtin')

  registry.register(
    {
      id: 'mcp.serve',
      path: ['mcp', 'serve'],
      summary:
        'Start a read-only stdio MCP server exposing AppGraph, schema, env, db, doctor, and growth probe tools',
      risk: 'low',
      effects: {
        local: 'read',
        remote: 'read',
      },
      auth: 'none',
      permissions: [],
      confirmation: 'none',
      mayIncurCost: false,
      supports: { dryRun: true, async: false, resume: false },
      outputMode: 'json',
      outputSchema: {
        type: 'object',
        properties: {
          protocol_version: { type: 'string' },
          tool_count: { type: 'number' },
          read_only_enforced: { type: 'boolean' },
        },
      },
      useWhen: ['Connecting Claude Code, Cursor, Codex, or another MCP host to read-only AISaaS probes'],
      avoidWhen: ['Running mutating deployment or migration actions (use gated CLI commands instead)'],
      inputSchema: {
        type: 'object',
        properties: {
          'dry-run': {
            type: 'boolean',
            description: 'Print advertised read-only MCP tool catalog without binding stdio',
          },
        },
      },
      examples: [
        'aisaaskit mcp serve',
        'aisaaskit mcp serve --dry-run --json',
      ],
    },
    (ctx) => {
      if (ctx.dryRun) {
        return okResult('mcp.serve', {
          protocol_version: MCP_PROTOCOL_VERSION,
          server_name: 'aisaaskit-mcp',
          server_version: CLI_VERSION,
          transport: 'stdio',
          read_only_enforced: true,
          tool_count: MCP_READONLY_TOOLS.length,
          tools: MCP_READONLY_TOOLS.map((t) => ({
            name: t.name,
            command: `aisaaskit ${[...t.commandPath, ...(t.fixedFlags ?? [])].join(' ')}`,
            description: t.description,
          })),
        })
      }
      throw new CliExecutionError({
        code: 'MCP_STDIO_DIRECT_ONLY',
        category: 'args',
        reason: 'Invoke `aisaaskit mcp serve` via the CLI binary for live stdio JSON-RPC framing, or pass `--dry-run --json` to inspect tools.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run `aisaaskit mcp config --json` to generate Claude Code / Cursor / Codex MCP config.',
      })
    },
    { service: 'mcp', owner: 'builtin' },
  )

  registry.register(
    {
      id: 'mcp.config',
      path: ['mcp', 'config'],
      summary:
        'Generate copy-paste MCP client configuration for Claude Code, Cursor, Codex, Antigravity, Windsurf, or generic MCP hosts',
      risk: 'low',
      effects: {
        local: 'none',
        remote: 'none',
      },
      auth: 'none',
      permissions: [],
      confirmation: 'none',
      mayIncurCost: false,
      supports: { dryRun: false, async: false, resume: false },
      outputMode: 'json',
      outputSchema: {
        type: 'object',
        properties: {
          client: { type: 'string' },
          config: { type: 'object' },
          protocol_version: { type: 'string' },
        },
      },
      useWhen: ['Generating copy-paste MCP server configuration for a coding agent'],
      avoidWhen: ['Starting the live MCP stdio server itself (use `aisaaskit mcp serve`)'],
      inputSchema: {
        type: 'object',
        properties: {
          client: {
            type: 'string',
            enum: [...SUPPORTED_MCP_CLIENTS],
            description:
              'Target coding-agent client format: generic, claude (alias: claude-code), cursor, codex, antigravity, or windsurf (default: generic)',
          },
        },
      },
      examples: [
        'aisaaskit mcp config --json',
        'aisaaskit mcp config --client claude --json',
        'aisaaskit mcp config --client claude-code --json',
        'aisaaskit mcp config --client cursor --json',
        'aisaaskit mcp config --client antigravity --json',
        'aisaaskit mcp config --client windsurf --json',
      ],
    },
    (ctx) => {
      const rawClient = (getStringFlag(ctx.flags, 'client') ?? 'generic').trim().toLowerCase()
      if (!(SUPPORTED_MCP_CLIENTS as readonly string[]).includes(rawClient)) {
        throw new CliExecutionError({
          code: 'INVALID_MCP_CLIENT',
          category: 'args',
          reason: `Unsupported --client "${rawClient}". Expected one of: ${SUPPORTED_MCP_CLIENTS.join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const client = normalizeMcpClient(rawClient)
      return okResult('mcp.config', {
        ...buildMcpClientConfig(client),
        protocol_version: MCP_PROTOCOL_VERSION,
        read_only_tools_count: MCP_READONLY_TOOLS.length,
      })
    },
    { service: 'mcp', owner: 'builtin' },
  )
}
