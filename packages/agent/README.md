# @aisaaskit/agent

Edge-ready AI agent runtime for AISaaS Kit — stateful tool loops, MCP client & server endpoints, D1/PostgreSQL/MySQL/R2 virtual workspace filesystems, golden evaluation harness, and HTTP/Cloudflare/E2B sandbox adapters.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/agent @aisaaskit/kit @aisaaskit/core zod
# or
npm install @aisaaskit/agent @aisaaskit/kit @aisaaskit/core zod
```

## Quickstart

```ts
import { z } from 'zod'
import { AiRouter, createOpenAiCompatibleGatewayTransport } from '@aisaaskit/kit/ai'
import { createAgent, createMemoryWorkspaceFS, defineAgentTool } from '@aisaaskit/agent'

const lookupDns = defineAgentTool({
  name: 'lookup_domain',
  description: 'Inspect domain status',
  parameters: z.object({ domain: z.string().min(1) }),
  execute: async ({ domain }) => ({ domain, httpsReady: true }),
})

const router = new AiRouter({
  transport: createOpenAiCompatibleGatewayTransport({ baseUrl: 'https://api.openai.com/v1', apiKey: process.env.OPENAI_API_KEY! }),
})

export const agent = createAgent({
  router,
  model: { provider: 'openai', model: 'gpt-4o-mini' },
  systemPrompt: 'You are a concise technical site auditor.',
  tools: [lookupDns],
  workspaceFs: createMemoryWorkspaceFS(),
})
```

## Key Subpath Exports

- `@aisaaskit/agent` — `createAgent`, `defineAgentTool`, `createAgentHandlers`, `createAgentSseResponse`, `createSqlAgentSessionStore`
- `@aisaaskit/agent/mcp-server` & `@aisaaskit/agent/mcp-client` — Streamable HTTP MCP servers (with metered credits support) and remote MCP tool clients
- `@aisaaskit/agent/workspace-fs` — `createMemoryWorkspaceFS`, `createSqlWorkspaceFS`, `createR2WorkspaceFS`, `createWorkspaceFsTools`
- `@aisaaskit/agent/sandbox` — `createCloudflareNativeSandboxAdapter`, `createE2BSandboxAdapter`, `createHttpSandboxAdapter`
- `@aisaaskit/agent/skills` & `@aisaaskit/agent/eval` — `SKILL.md` registry/loader and `defineAgentEvalSuite` / `runAgentEval` golden evaluation harness

## License

MIT
