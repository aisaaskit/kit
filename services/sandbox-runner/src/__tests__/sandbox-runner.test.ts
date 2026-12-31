import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createCloudflareSandboxAdapter,
  createHttpSandboxAdapter,
  createSandboxTools,
} from '@aisaaskit/agent/sandbox'
import {
  createCloudflareR2Storage,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '@aisaaskit/kit/storage'
import { createR2WorkspaceFS } from '@aisaaskit/agent/workspace-fs'
import {
  collectExtraReadOnlyRuntimeBinds,
  createSandboxRunnerServer,
  createSandboxServer,
  detectBwrapPath,
  detectPreferredShellPath,
  parseAllowHostProcessEnv,
  parseDisableNetworkEnv,
  parseSandboxCliArgs,
  parseStrictNetworkEnv,
  SANDBOX_RUNNER_VERSION,
  type SandboxRunnerServer,
} from '../server.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function createInMemoryR2Bucket(): R2BucketLike & { rawKeys(): string[]; readText(key: string): string | null } {
  interface StoredEntry {
    bytes: Uint8Array
    etag: string
    uploaded: Date
    httpMetadata?: R2PutOptionsLike['httpMetadata']
    customMetadata?: Record<string, string>
  }

  const store = new Map<string, StoredEntry>()
  let seq = 0

  const toMeta = (key: string, entry: StoredEntry): R2ObjectLike => ({
    key,
    size: entry.bytes.byteLength,
    etag: entry.etag,
    uploaded: entry.uploaded,
    httpMetadata: entry.httpMetadata,
    customMetadata: entry.customMetadata,
  })

  return {
    rawKeys() {
      return [...store.keys()].sort()
    },
    readText(key: string) {
      const entry = store.get(key)
      return entry ? decoder.decode(entry.bytes) : null
    },
    async put(key, value, options) {
      const bytes =
        typeof value === 'string'
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(0)
      seq += 1
      const entry: StoredEntry = {
        bytes,
        etag: `etag-${seq}`,
        uploaded: new Date(),
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      }
      store.set(key, entry)
      return toMeta(key, entry)
    },
    async get(key) {
      const entry = store.get(key)
      if (!entry) return null
      const obj: R2ObjectBodyLike = {
        ...toMeta(key, entry),
        async arrayBuffer() {
          const copy = new Uint8Array(entry.bytes.byteLength)
          copy.set(entry.bytes)
          return copy.buffer
        },
        async text() {
          return decoder.decode(entry.bytes)
        },
        async json<T = unknown>() {
          return JSON.parse(decoder.decode(entry.bytes)) as T
        },
      }
      return obj
    },
    async head(key) {
      const entry = store.get(key)
      return entry ? toMeta(key, entry) : null
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) store.delete(k)
    },
    async list(options) {
      const prefix = options?.prefix ?? ''
      const matched = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
      const objects = matched.map((k) => toMeta(k, store.get(k)!))
      return {
        objects,
        truncated: false,
      }
    },
  }
}

describe('@aisaaskit/sandbox-runner end-to-end', () => {
  const apiKey = 'test-runner-secret-key-9876543210'
  let dataDir: string
  let runner: SandboxRunnerServer
  let baseUrl: string

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-sandbox-runner-test-'))
    runner = createSandboxRunnerServer({
      dataDir,
      apiKey,
      host: '127.0.0.1',
      port: 0,
      isolation: 'auto',
      maxTimeoutMs: 15_000,
      maxOutputBytes: 64 * 1024,
    })
    const info = await runner.start()
    baseUrl = info.url
  })

  afterAll(async () => {
    await runner.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it('1. enforces auth on POST endpoints, allows unauthenticated /healthz, and blocks non-loopback without apiKey', async () => {
    // Non-loopback host without apiKey must fail fast
    expect(() =>
      createSandboxRunnerServer({
        host: '0.0.0.0',
        port: 0,
        dataDir,
      }),
    ).toThrow(/non-loopback/i)

    // GET /healthz needs no auth
    const healthRes = await fetch(`${baseUrl}/healthz`)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as {
      ok: boolean
      isolation: string
      version: string
    }
    expect(health.ok).toBe(true)
    expect(['bwrap', 'process']).toContain(health.isolation)
    expect(health.version).toBe(SANDBOX_RUNNER_VERSION)

    // Missing Bearer -> 401
    const noAuthRes = await fetch(`${baseUrl}/sandboxes/auth-sb/files/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/workspace' }),
    })
    expect(noAuthRes.status).toBe(401)

    // Wrong Bearer -> 401
    const wrongAuthRes = await fetch(`${baseUrl}/sandboxes/auth-sb/files/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token-value',
      },
      body: JSON.stringify({ path: '/workspace' }),
    })
    expect(wrongAuthRes.status).toBe(401)

    // Valid Bearer -> 200
    const okRes = await fetch(`${baseUrl}/sandboxes/auth-sb/files/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ path: '/workspace' }),
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ files: [] })

    // Invalid sandboxId (path traversal) -> 400
    const badIdRes = await fetch(`${baseUrl}/files/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'x-sandbox-id': '../escape',
      },
      body: JSON.stringify({ path: '/workspace' }),
    })
    expect(badIdRes.status).toBe(400)
  })

  it('2. supports fs write/read/edit/list/stat/delete, createSandboxTools, and blocks path traversal & symlink escapes', async () => {
    const sandboxId = 'fs-test-box'
    const sandbox = createHttpSandboxAdapter({
      baseUrl,
      apiKey,
      sandboxId,
    })

    // Write nested files
    const w1 = await sandbox.fs.write('src/hello.ts', 'export const greeting = "hello"\n', {
      contentType: 'text/typescript; charset=utf-8',
    })
    expect(w1.path).toBe('src/hello.ts')
    expect(w1.size).toBeGreaterThan(0)

    await sandbox.fs.write('README.md', '# Demo\nLine 2\nLine 3\n')
    await sandbox.fs.write('src/nested/deep.txt', 'deep content')

    // Read & edit
    const read1 = await sandbox.fs.read('src/hello.ts')
    expect(read1.content).toBe('export const greeting = "hello"\n')

    const editRes = await sandbox.fs.edit('src/hello.ts', [
      { target: '"hello"', replacement: '"world"' },
    ])
    expect(editRes.appliedEdits).toBe(1)
    expect(editRes.replacements).toBe(1)

    const readAfterEdit = await sandbox.fs.read('src/hello.ts')
    expect(readAfterEdit.content).toContain('"world"')

    // List recursive vs shallow
    const allFiles = await sandbox.fs.list()
    expect(allFiles.map((f) => f.path)).toEqual([
      'README.md',
      'src/hello.ts',
      'src/nested/deep.txt',
    ])

    const topOnly = await sandbox.fs.list('', { recursive: false })
    expect(topOnly.map((f) => f.path)).toEqual(['README.md'])

    const srcShallow = await sandbox.fs.list('src', { recursive: false })
    expect(srcShallow.map((f) => f.path)).toEqual(['src/hello.ts'])

    // Stat existing & missing
    const st = await sandbox.fs.stat('src/hello.ts')
    expect(st).not.toBeNull()
    expect(st?.path).toBe('src/hello.ts')
    expect(await sandbox.fs.stat('does-not-exist.txt')).toBeNull()

    // Drive via createSandboxTools
    const tools = createSandboxTools(sandbox)
    const bashTool = tools.find((t) => t.name === 'bash_exec')
    const fsReadTool = tools.find((t) => t.name === 'fs_read')
    expect(bashTool).toBeDefined()
    expect(fsReadTool).toBeDefined()

    const toolRead = (await fsReadTool!.execute({ path: 'src/hello.ts' })) as {
      content: string
    }
    expect(toolRead.content).toContain('"world"')

    const toolExec = (await bashTool!.execute({ command: 'cat src/hello.ts' })) as {
      exit_code: number
      stdout: string
    }
    expect(toolExec.exit_code).toBe(0)
    expect(toolExec.stdout).toContain('"world"')

    // Server-side path traversal rejection (direct HTTP bypassing client normalization)
    for (const maliciousPath of [
      '../../etc/passwd',
      '/workspace/../../etc/passwd',
      '/etc/passwd',
      '/workspace2/secret.txt',
    ]) {
      const travRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/read`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ path: maliciousPath }),
      })
      expect([400, 403]).toContain(travRes.status)
    }

    // Symlink escape blocked: create a symlink inside sandbox workspace pointing outside workspace
    const outsideFile = path.join(dataDir, 'outside-secret.txt')
    await fs.writeFile(outsideFile, 'TOP_SECRET_HOST_DATA', 'utf8')
    const workspaceDir = path.join(dataDir, sandboxId, 'workspace')
    await fs.symlink(outsideFile, path.join(workspaceDir, 'escape-link.txt'))
    await fs.symlink(dataDir, path.join(workspaceDir, 'escape-dir'))

    const symReadRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ path: '/workspace/escape-link.txt' }),
    })
    expect(symReadRes.status).toBe(403)

    const symDirReadRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ path: '/workspace/escape-dir/outside-secret.txt' }),
    })
    expect(symDirReadRes.status).toBe(403)

    const symWriteRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/write`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        path: '/workspace/escape-dir/pwned.txt',
        content: 'nope',
      }),
    })
    expect(symWriteRes.status).toBe(403)

    // Listing workspace must NOT include files reached via escaping symlinks
    const listedWithSymlinks = await sandbox.fs.list()
    expect(listedWithSymlinks.some((f) => f.path.includes('escape-link'))).toBe(false)
    expect(listedWithSymlinks.some((f) => f.path.includes('outside-secret'))).toBe(false)

    // Delete file & verify missing delete returns false
    expect(await sandbox.fs.delete('src/nested/deep.txt')).toBe(true)
    expect(await sandbox.fs.delete('src/nested/deep.txt')).toBe(false)
    expect(await sandbox.fs.stat('src/nested/deep.txt')).toBeNull()
  })

  it('3. executes shell & python3 scripts with stdin, non-zero exit codes, timeout enforcement, and scrubbed env', async () => {
    const sandbox = createHttpSandboxAdapter({
      baseUrl,
      apiKey,
      sandboxId: 'exec-test-box',
    })

    // Shell command
    const shRes = await sandbox.exec('echo "hello sandbox"')
    expect(shRes.exitCode).toBe(0)
    expect(shRes.stdout.trim()).toBe('hello sandbox')
    expect(shRes.timedOut).toBe(false)

    // Python3 with stdin piping
    const pyRes = await sandbox.exec(
      `python3 -c "import sys, json; data = json.loads(sys.stdin.read()); print(json.dumps({'sum': data['a'] + data['b']}))"`,
      { stdin: JSON.stringify({ a: 19, b: 23 }) },
    )
    expect(pyRes.exitCode).toBe(0)
    expect(JSON.parse(pyRes.stdout.trim())).toEqual({ sum: 42 })

    // Non-zero exit code
    const failRes = await sandbox.exec('echo "boom" >&2; exit 42')
    expect(failRes.exitCode).toBe(42)
    expect(failRes.stderr.trim()).toBe('boom')
    expect(failRes.timedOut).toBe(false)

    // Timeout enforcement kills child process cleanly
    const started = Date.now()
    const timeoutRes = await sandbox.exec('sleep 10', { timeoutMs: 350 })
    const elapsed = Date.now() - started
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.exitCode).not.toBe(0)
    expect(elapsed).toBeLessThan(3_000)

    // Output byte cap prevents runaway output from OOMing the server
    const bigRes = await sandbox.exec(
      `python3 -c "import sys; sys.stdout.write('A' * 200000)"`,
    )
    expect(bigRes.exitCode).toBe(0)
    expect(Buffer.byteLength(bigRes.stdout, 'utf8')).toBeLessThanOrEqual(64 * 1024)

    // Scrubbed env: host secrets MUST NOT leak, while explicit opts.env IS passed
    const prevApiKey = process.env.SANDBOX_API_KEY
    const prevOpenAi = process.env.OPENAI_API_KEY
    process.env.SANDBOX_API_KEY = 'HOST_LEAK_CANARY_SANDBOX_KEY'
    process.env.OPENAI_API_KEY = 'sk-HOST_LEAK_CANARY_OPENAI'
    try {
      const envRes = await sandbox.exec('env', {
        env: { CUSTOM_USER_FLAG: 'visible-42' },
      })
      expect(envRes.exitCode).toBe(0)
      expect(envRes.stdout).not.toContain('HOST_LEAK_CANARY_SANDBOX_KEY')
      expect(envRes.stdout).not.toContain('sk-HOST_LEAK_CANARY_OPENAI')
      expect(envRes.stdout).toContain('CUSTOM_USER_FLAG=visible-42')
    } finally {
      if (prevApiKey === undefined) delete process.env.SANDBOX_API_KEY
      else process.env.SANDBOX_API_KEY = prevApiKey
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAi
    }
  })

  it('4. supports bridgeStdioMcp calling a real stdio JSON-RPC MCP server inside the sandbox', async () => {
    const sandbox = createHttpSandboxAdapter({
      baseUrl,
      apiKey,
      sandboxId: 'mcp-stdio-box',
    })

    const mcpServerScript = `
import * as readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  const req = JSON.parse(trimmed)
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'sandbox-calc', version: '1.0.0' },
      },
    }) + '\\n')
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: 'multiply',
          description: 'Multiply two integers',
          inputSchema: {
            type: 'object',
            properties: {
              a: { type: 'number' },
              b: { type: 'number' },
            },
            required: ['a', 'b'],
          },
        }],
      },
    }) + '\\n')
  } else if (req.method === 'tools/call') {
    const { a, b } = req.params.arguments
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: String(a * b) }],
      },
    }) + '\\n')
  }
  process.exit(0)
})
`
    await sandbox.fs.write('mcp/calc.mjs', mcpServerScript)

    const mcpClient = sandbox.bridgeStdioMcp!({
      name: 'sandbox-calc',
      command: process.execPath,
      args: ['mcp/calc.mjs'],
    })

    const init = await mcpClient.initialize()
    expect(init.serverInfo?.name).toBe('sandbox-calc')

    const tools = await mcpClient.listTools()
    expect(tools).toHaveLength(1)
    expect(tools[0]?.name).toBe('multiply')

    const callRes = await mcpClient.callTool('multiply', { a: 6, b: 7 })
    expect(callRes.ok).toBe(true)
    expect(callRes.isError).toBe(false)
    expect(callRes.content[0]?.text).toBe('42')
  })

  it('5. supports syncToR2 backing up workspace files to an in-memory ObjectStorageAdapter', async () => {
    const sandbox = createHttpSandboxAdapter({
      baseUrl,
      apiKey,
      sandboxId: 'r2-sync-box',
    })

    await sandbox.fs.write('report/summary.md', '# Weekly Summary\nAll green.\n', {
      contentType: 'text/markdown; charset=utf-8',
    })
    await sandbox.fs.write('report/data.json', JSON.stringify({ score: 99 }), {
      contentType: 'application/json; charset=utf-8',
    })

    const mockBucket = createInMemoryR2Bucket()
    const storage = createCloudflareR2Storage(mockBucket)

    const syncRes = await sandbox.syncToR2!({
      storage,
      ownerId: 'owner-42',
    })

    expect(syncRes.syncedFiles).toEqual(['report/data.json', 'report/summary.md'])
    const storedKeys = mockBucket.rawKeys()
    expect(storedKeys).toHaveLength(2)
    expect(storedKeys.every((k) => k.startsWith('owners/owner-42/'))).toBe(true)

    const r2Fs = createR2WorkspaceFS({ storage, ownerId: 'owner-42' })
    expect((await r2Fs.read('report/summary.md')).content).toBe('# Weekly Summary\nAll green.\n')
    expect(JSON.parse((await r2Fs.read('report/data.json')).content)).toEqual({ score: 99 })
  })

  it('5b. round-trips binary files via base64 encoding without corruption', async () => {
    const sandbox = createHttpSandboxAdapter({ baseUrl, apiKey, sandboxId: 'binary-box' })
    const png = new Uint8Array(512)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (let i = 8; i < png.length; i++) png[i] = i % 256

    const stat = await sandbox.fs.write('outputs/chart.png', png, { contentType: 'image/png' })
    expect(stat.size).toBe(512)
    expect(await sandbox.fs.readBytes!('outputs/chart.png')).toEqual(png)
    expect(await sandbox.fs.readBytes!('outputs/missing.png')).toBeNull()

    // utf8 path unchanged
    await sandbox.fs.write('outputs/a.txt', 'héllo ✓')
    expect((await sandbox.fs.read('outputs/a.txt')).content).toBe('héllo ✓')
    expect(decoder.decode((await sandbox.fs.readBytes!('outputs/a.txt'))!)).toBe('héllo ✓')

    const post = (endpoint: string, body: unknown) =>
      fetch(`${baseUrl}/sandboxes/binary-box${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      })

    const readRes = await post('/files/read', { path: 'outputs/chart.png', encoding: 'base64' })
    const readJson = (await readRes.json()) as Record<string, unknown>
    expect(readJson.encoding).toBe('base64')
    expect(readJson.contentType).toBe('image/png')
    expect(readJson.size).toBe(512)

    // contentType inferred from extension for files written outside the adapter
    const pdfWrite = await post('/files/write', {
      path: 'outputs/doc.pdf',
      content: Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0x00]).toString('base64'),
      encoding: 'base64',
    })
    expect(pdfWrite.status).toBe(200)
    const inferred = (await (
      await post('/files/read', { path: 'outputs/doc.pdf', encoding: 'base64' })
    ).json()) as Record<string, unknown>
    expect(inferred.contentType).toBe('application/pdf')
    expect(Buffer.from(String(inferred.content), 'base64')).toEqual(
      Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0x00]),
    )

    const badRes = await post('/files/write', {
      path: 'outputs/bad.bin',
      content: 'not*valid*base64!',
      encoding: 'base64',
    })
    expect(badRes.status).toBe(400)
  })

  it('6. destroy wipes the sandbox workspace cleanly', async () => {
    const sandboxId = 'destroy-test-box'
    const sandbox = createHttpSandboxAdapter({
      baseUrl,
      apiKey,
      sandboxId,
    })

    await sandbox.fs.write('temp/work.txt', 'ephemeral')
    expect((await sandbox.fs.list()).map((f) => f.path)).toEqual(['temp/work.txt'])

    await sandbox.destroy()

    // Directory on disk should be gone
    await expect(fs.access(path.join(dataDir, sandboxId))).rejects.toThrow()
    expect(await sandbox.fs.list()).toEqual([])
    expect(await sandbox.fs.stat('temp/work.txt')).toBeNull()
  })

  it('7. supports direct root-path mode (/exec, /files/* with x-sandbox-id) matching createCloudflareSandboxAdapter', async () => {
    const cfSandbox = createCloudflareSandboxAdapter({
      sandboxId: 'cf-container-box',
      authToken: apiKey,
      binding: {
        fetch: (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          const rewritten = url.replace('https://sandbox.internal', baseUrl)
          return fetch(rewritten, init)
        },
      },
    })

    await cfSandbox.fs.write('notes/cf.txt', 'hello from cloudflare containers')
    const read = await cfSandbox.fs.read('notes/cf.txt')
    expect(read.content).toBe('hello from cloudflare containers')

    const execRes = await cfSandbox.exec('cat notes/cf.txt')
    expect(execRes.exitCode).toBe(0)
    expect(execRes.stdout).toBe('hello from cloudflare containers')

    await cfSandbox.destroy()
    expect(await cfSandbox.fs.list()).toEqual([])
  })

  describe('8. streaming exec (/exec/stream)', () => {
    interface SseFrame {
      event: string
      data: Record<string, unknown>
    }

    const authHeaders = (extra: Record<string, string> = {}) => ({
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...extra,
    })

    async function* readSse(res: Response): AsyncGenerator<SseFrame> {
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx: number
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          let event = 'message'
          const dataLines: string[] = []
          for (const line of raw.split('\n')) {
            if (line.startsWith(':')) continue
            if (line.startsWith('event: ')) event = line.slice(7)
            else if (line.startsWith('data: ')) dataLines.push(line.slice(6))
          }
          if (dataLines.length === 0) continue
          yield { event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> }
        }
      }
    }

    async function collect(res: Response): Promise<SseFrame[]> {
      const frames: SseFrame[] = []
      for await (const f of readSse(res)) frames.push(f)
      return frames
    }

    it('healthz advertises streaming support', async () => {
      const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as { streaming?: boolean }
      expect(health.streaming).toBe(true)
    })

    it('requires auth on the stream route', async () => {
      const res = await fetch(`${baseUrl}/sandboxes/stream-box/exec/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo hi' }),
      })
      expect(res.status).toBe(401)
    })

    it('streams interleaved stdout/stderr in order with a final exit frame', async () => {
      const script = [
        'import sys, time',
        'print("out-1"); time.sleep(0.15)',
        'print("err-1", file=sys.stderr); time.sleep(0.15)',
        'print("out-2"); time.sleep(0.15)',
        'print("err-2", file=sys.stderr); time.sleep(0.15)',
        'print("héllo-✓")',
        'sys.exit(3)',
      ].join('\n')
      await fetch(`${baseUrl}/sandboxes/stream-box/files/write`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ path: 'stream.py', content: script }),
      })
      const res = await fetch(`${baseUrl}/sandboxes/stream-box/exec/stream`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ command: 'python3 -u stream.py', network: 'off' }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const frames = await collect(res)
      const merged: Array<{ event: string; text: string }> = []
      for (const f of frames) {
        if (f.event !== 'stdout' && f.event !== 'stderr') continue
        const chunk = String(f.data.chunk)
        const prev = merged.at(-1)
        if (prev && prev.event === f.event) prev.text += chunk
        else merged.push({ event: f.event, text: chunk })
      }
      const outputs = merged.map((m) => `${m.event}:${m.text.trim()}`)
      expect(outputs).toEqual([
        'stdout:out-1',
        'stderr:err-1',
        'stdout:out-2',
        'stderr:err-2',
        'stdout:héllo-✓',
      ])
      const exit = frames.at(-1)!
      expect(exit.event).toBe('exit')
      expect(exit.data.exitCode).toBe(3)
      expect(typeof exit.data.durationMs).toBe('number')
      expect(exit.data.durationMs as number).toBeGreaterThanOrEqual(500)
      expect(exit.data.timedOut).toBe(false)
      expect(exit.data.cancelled).toBe(false)
      expect(exit.data.truncated).toBe(false)
    })

    it('rejects an invalid network value', async () => {
      const res = await fetch(`${baseUrl}/sandboxes/stream-box/exec/stream`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ command: 'echo hi', network: 'maybe' }),
      })
      expect(res.status).toBe(400)
    })

    it('reports timedOut in the exit frame', async () => {
      const started = Date.now()
      const res = await fetch(`${baseUrl}/sandboxes/stream-box/exec/stream`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ command: 'echo start; sleep 10', timeoutMs: 400 }),
      })
      const frames = await collect(res)
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(frames[0]).toEqual({ event: 'stdout', data: { chunk: 'start\n' } })
      const exit = frames.at(-1)!
      expect(exit.event).toBe('exit')
      expect(exit.data.timedOut).toBe(true)
      expect(exit.data.exitCode).toBe(124)
    })

    it('kills the process group when the client disconnects', async () => {
      // 1. Verify active runner (bwrap or process) terminates the sandboxed command on client abort
      {
        const sandboxId = 'stream-abort-box'
        const controller = new AbortController()
        const res = await fetch(`${baseUrl}/sandboxes/${sandboxId}/exec/stream`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            command: 'echo ready; sleep 0.6; echo STILL_ALIVE > survived.txt',
          }),
          signal: controller.signal,
        })
        const iter = readSse(res)
        const first = await iter.next()
        expect(first.value).toEqual({ event: 'stdout', data: { chunk: 'ready\n' } })

        controller.abort()
        await iter.return(undefined).catch(() => undefined)

        await new Promise((r) => setTimeout(r, 900))
        await expect(
          fs.access(path.join(dataDir, sandboxId, 'workspace', 'survived.txt')),
        ).rejects.toThrow()
      }

      // 2. Verify host PGID termination explicitly under process isolation (real host PID)
      const procDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-proc-abort-test-'))
      const procRunner = createSandboxRunnerServer({
        dataDir: procDataDir,
        apiKey,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
        maxTimeoutMs: 15_000,
      })
      try {
        const procInfo = await procRunner.start()
        const sandboxId = 'stream-abort-proc-box'
        const controller = new AbortController()
        const res = await fetch(`${procInfo.url}/sandboxes/${sandboxId}/exec/stream`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ command: 'echo $$ > sleeper.pid; echo ready; exec sleep 30' }),
          signal: controller.signal,
        })
        const iter = readSse(res)
        const first = await iter.next()
        expect(first.value).toEqual({ event: 'stdout', data: { chunk: 'ready\n' } })

        const pid = Number(
          (await fs.readFile(path.join(procDataDir, sandboxId, 'workspace', 'sleeper.pid'), 'utf8')).trim(),
        )
        expect(pid).toBeGreaterThan(0)
        expect(() => process.kill(pid, 0)).not.toThrow()

        controller.abort()
        await iter.return(undefined).catch(() => undefined)

        const deadline = Date.now() + 3_000
        let alive = true
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0)
            await new Promise((r) => setTimeout(r, 50))
          } catch {
            alive = false
            break
          }
        }
        expect(alive).toBe(false)
      } finally {
        await procRunner.close()
        await fs.rm(procDataDir, { recursive: true, force: true })
      }
    })

    it('supports root-mode /exec/stream with x-sandbox-id', async () => {
      const res = await fetch(`${baseUrl}/exec/stream`, {
        method: 'POST',
        headers: authHeaders({ 'x-sandbox-id': 'stream-root-box' }),
        body: JSON.stringify({ command: 'echo rooted; echo oops >&2' }),
      })
      expect(res.status).toBe(200)
      const frames = await collect(res)
      const stdout = frames.filter((f) => f.event === 'stdout').map((f) => f.data.chunk).join('')
      const stderr = frames.filter((f) => f.event === 'stderr').map((f) => f.data.chunk).join('')
      expect(stdout).toBe('rooted\n')
      expect(stderr).toBe('oops\n')
      expect(frames.at(-1)?.event).toBe('exit')
      expect(frames.at(-1)?.data.exitCode).toBe(0)
    })

    it('P1-03: preserves 1:1 terminal state parity across HTTP /exec and SSE /exec/stream (success, non-zero, timeout, large truncated exit 0, cancel)', async () => {
      const sandbox = createHttpSandboxAdapter({
        baseUrl,
        apiKey,
        sandboxId: 'parity-box',
      })

      // 1. Success parity
      const httpOk = await sandbox.exec('printf "ok-out\\n"; printf "ok-err\\n" >&2')
      const sseOk = await sandbox.execStream!('printf "ok-out\\n"; printf "ok-err\\n" >&2')
      for (const r of [httpOk, sseOk]) {
        expect(r.ok).toBe(true)
        expect(r.status).toBe('completed')
        expect(r.exitCode).toBe(0)
        expect(r.stdout).toBe('ok-out\n')
        expect(r.stderr).toBe('ok-err\n')
        expect(r.timedOut).toBe(false)
        expect(r.cancelled).toBe(false)
        expect(r.canceled).toBe(false)
        expect(r.truncated).toBe(false)
        expect(r.stdoutTruncated).toBe(false)
        expect(r.stderrTruncated).toBe(false)
      }

      // 2. Non-zero exit parity
      const httpFail = await sandbox.exec('printf "fail-err\\n" >&2; exit 7')
      const sseFail = await sandbox.execStream!('printf "fail-err\\n" >&2; exit 7')
      for (const r of [httpFail, sseFail]) {
        expect(r.ok).toBe(false)
        expect(r.status).toBe('failed')
        expect(r.exitCode).toBe(7)
        expect(r.stderr).toBe('fail-err\n')
        expect(r.timedOut).toBe(false)
        expect(r.cancelled).toBe(false)
        expect(r.truncated).toBe(false)
      }

      // 3. Timeout parity
      const httpTimeout = await sandbox.exec('sleep 10', { timeoutMs: 250 })
      const sseTimeout = await sandbox.execStream!('sleep 10', { timeoutMs: 250 })
      for (const r of [httpTimeout, sseTimeout]) {
        expect(r.ok).toBe(false)
        expect(r.status).toBe('timed_out')
        expect(r.timedOut).toBe(true)
        expect(r.exitCode).toBe(124)
        expect(r.cancelled).toBe(false)
      }

      // 4. Large truncated output with exitCode === 0 preserves exit 0 AND truncated: true on BOTH HTTP & SSE
      const bigCmd = `python3 -c "import sys; sys.stdout.write('Z' * 150000)"`
      const httpTrunc = await sandbox.exec(bigCmd)
      const sseTrunc = await sandbox.execStream!(bigCmd)
      for (const r of [httpTrunc, sseTrunc]) {
        expect(r.ok).toBe(true)
        expect(r.status).toBe('completed')
        expect(r.exitCode).toBe(0)
        expect(r.truncated).toBe(true)
        expect(r.stdoutTruncated).toBe(true)
        expect(r.stderrTruncated).toBe(false)
        expect(Buffer.byteLength(r.stdout, 'utf8')).toBeLessThanOrEqual(64 * 1024)
      }
      expect(sseTrunc.stdout).toBe(httpTrunc.stdout)

      // Raw SSE stream emits strictly one terminal exit frame with full parity fields
      const rawSseRes = await fetch(`${baseUrl}/sandboxes/parity-box/exec/stream`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ command: bigCmd }),
      })
      const rawFrames = await collect(rawSseRes)
      const exitFrames = rawFrames.filter((f) => f.event === 'exit')
      expect(exitFrames).toHaveLength(1)
      expect(exitFrames[0]!.data).toMatchObject({
        ok: true,
        status: 'completed',
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        canceled: false,
        truncated: true,
        stdoutTruncated: true,
        stderrTruncated: false,
      })

      // 5. Large truncated stderr parity
      const bigErrCmd = `python3 -c "import sys; sys.stderr.write('E' * 150000)"`
      const httpErrTrunc = await sandbox.exec(bigErrCmd)
      const sseErrTrunc = await sandbox.execStream!(bigErrCmd)
      for (const r of [httpErrTrunc, sseErrTrunc]) {
        expect(r.exitCode).toBe(0)
        expect(r.truncated).toBe(true)
        expect(r.stdoutTruncated).toBe(false)
        expect(r.stderrTruncated).toBe(true)
      }

      // 6. Cancellation parity via AbortSignal
      const ac = new AbortController()
      setTimeout(() => ac.abort('cancel_test'), 100)
      const sseCanceled = await sandbox.execStream!('sleep 10', { signal: ac.signal })
      expect(sseCanceled.ok).toBe(false)
      expect(sseCanceled.status).toBe('canceled')
      expect(sseCanceled.exitCode).toBeNull()
      expect(sseCanceled.cancelled).toBe(true)
      expect(sseCanceled.canceled).toBe(true)
      expect(sseCanceled.timedOut).toBe(false)
    })
  })

  describe('9. security hardening regressions', () => {
    const authHeaders = () => ({
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    })

    it('rejects LD_PRELOAD and other dangerous env vars on /exec and /exec/stream', async () => {
      const dangerousVars = [
        'LD_PRELOAD',
        'LD_LIBRARY_PATH',
        'LD_AUDIT',
        'LD_DEBUG_OUTPUT',
        'DYLD_INSERT_LIBRARIES',
        'BASH_ENV',
        'ENV',
        'NODE_OPTIONS',
        'PYTHONPATH',
        'GCONV_PATH',
        'IFS',
      ]

      for (const envKey of dangerousVars) {
        const res = await fetch(`${baseUrl}/sandboxes/env-sec-box/exec`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            command: 'echo should-not-run',
            env: { [envKey]: '/tmp/evil.so' },
          }),
        })
        expect(res.status, `expected 400 for ${envKey}`).toBe(400)
        const json = (await res.json()) as { error?: string }
        expect(json.error).toMatch(/forbidden environment variable/i)
      }
    })

    it('blocks chained dangling symlink write escapes and writing through any symlink', async () => {
      const sandboxId = 'symlink-chain-box'
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-outside-escape-'))
      try {
        const initRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/write`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ path: 'seed.txt', content: 'ok' }),
        })
        expect(initRes.status).toBe(200)

        const workspaceDir = path.join(dataDir, sandboxId, 'workspace')
        await fs.symlink(outsideDir, path.join(workspaceDir, 'escape_dir'))
        await fs.symlink('escape_dir/pwn.txt', path.join(workspaceDir, 'leaf_link'))
        await fs.symlink('seed.txt', path.join(workspaceDir, 'internal_link'))

        const chainWriteRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/write`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ path: 'leaf_link', content: 'PWNED' }),
        })
        expect(chainWriteRes.status).toBe(403)
        await expect(fs.access(path.join(outsideDir, 'pwn.txt'))).rejects.toThrow()

        const internalSymWriteRes = await fetch(`${baseUrl}/sandboxes/${sandboxId}/files/write`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ path: 'internal_link', content: 'OVERWRITTEN' }),
        })
        expect(internalSymWriteRes.status).toBe(403)
        expect(await fs.readFile(path.join(workspaceDir, 'seed.txt'), 'utf8')).toBe('ok')
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true })
      }
    })

    it('enforces maxConcurrentExecs cap and kills active execs on destroy()', async () => {
      const capDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-cap-test-'))
      const capRunner = createSandboxRunnerServer({
        dataDir: capDataDir,
        apiKey,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
        maxConcurrentExecs: 1,
      })
      try {
        const info = await capRunner.start()
        const slowExecPromise = fetch(`${info.url}/sandboxes/cap-box/exec`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ command: 'sleep 10', timeoutMs: 5_000 }),
        })
        await new Promise((r) => setTimeout(r, 100))

        const overflowRes = await fetch(`${info.url}/sandboxes/cap-box/exec`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ command: 'echo blocked' }),
        })
        expect(overflowRes.status).toBe(429)

        const destroyStart = Date.now()
        const destroyRes = await fetch(`${info.url}/sandboxes/cap-box/destroy`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({}),
        })
        expect(destroyRes.status).toBe(200)

        const slowRes = await slowExecPromise
        expect(Date.now() - destroyStart).toBeLessThan(2_000)
        expect(slowRes.status).toBe(200)
      } finally {
        await capRunner.close()
        await fs.rm(capDataDir, { recursive: true, force: true })
      }
    })
  })

  describe('10. baseline hardening (workspace quota, concurrency cap, idle TTL GC, healthz)', () => {
    it('advertises multiTenantSafe: false and configured limits in /healthz', async () => {
      const res = await fetch(`${baseUrl}/healthz`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        multiTenantSafe: boolean
        limits: {
          maxWorkspaceBytes: number
          maxConcurrentExecs: number
          idleTtlMs: number
        }
      }
      expect(body.multiTenantSafe).toBe(false)
      expect(body.limits.maxWorkspaceBytes).toBeGreaterThan(0)
      expect(body.limits.maxConcurrentExecs).toBeGreaterThan(0)
      expect(body.limits.idleTtlMs).toBeGreaterThan(0)
    })

    it('enforces maxWorkspaceBytes quota across files, allows overwrite within quota, and caps concurrency with 429', async () => {
      const tightDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-sandbox-tight-'))
      const tightRunner = createSandboxRunnerServer({
        dataDir: tightDir,
        apiKey,
        host: '127.0.0.1',
        port: 0,
        maxFileBytes: 4096,
        maxWorkspaceBytes: 2048,
        maxConcurrentExecs: 1,
        idleTtlMs: 5_000,
      })
      const info = await tightRunner.start()
      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      }
      try {
        const w1 = await fetch(`${info.url}/sandboxes/quota-sb/files/write`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: 'a.txt', content: 'a'.repeat(1500) }),
        })
        expect(w1.status).toBe(200)

        const w2 = await fetch(`${info.url}/sandboxes/quota-sb/files/write`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: 'a.txt', content: 'b'.repeat(1800) }),
        })
        expect(w2.status).toBe(200)

        const w3 = await fetch(`${info.url}/sandboxes/quota-sb/files/write`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: 'b.txt', content: 'c'.repeat(500) }),
        })
        expect(w3.status).toBe(413)

        const slowReq = fetch(`${info.url}/sandboxes/conc-a/exec`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ command: 'sleep 0.4; echo done' }),
        })
        await new Promise((r) => setTimeout(r, 60))
        const blockedReq = await fetch(`${info.url}/sandboxes/conc-b/exec`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ command: 'echo blocked' }),
        })
        expect(blockedReq.status).toBe(429)

        const slowRes = await slowReq
        expect(slowRes.status).toBe(200)

        const afterRes = await fetch(`${info.url}/sandboxes/conc-b/exec`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ command: 'echo ok' }),
        })
        expect(afterRes.status).toBe(200)

        const notYet = await tightRunner.cleanupExpiredSandboxes(Date.now())
        expect(notYet.removed).toEqual([])

        const purged = await tightRunner.cleanupExpiredSandboxes(Date.now() + 10_000)
        expect(purged.removed).toContain('quota-sb')
        expect(purged.removed).toContain('conc-a')
        expect(purged.removed).toContain('conc-b')
      } finally {
        await tightRunner.close()
        await fs.rm(tightDir, { recursive: true, force: true })
      }
    })

    it('syncs SANDBOX_RUNNER_VERSION to 0.7.14, probes bwrap namespace capability, and prefers /bin/bash for ulimit', () => {
      expect(SANDBOX_RUNNER_VERSION).toBe('0.7.14')

      const noStandardPaths = () => {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }

      // Docker container without CAP_SYS_ADMIN: `which bwrap` succeeds, namespace probe fails with EPERM -> null ('process' fallback)
      const calls: Array<{ cmd: string; args: readonly string[]; stdio?: unknown }> = []
      const unprivilegedResult = detectBwrapPath({
        platform: 'linux',
        accessSyncImpl: noStandardPaths,
        existsSyncImpl: (p) => p === '/bin/true',
        execFileSyncImpl: ((cmd: string, args?: readonly string[], opts?: { stdio?: unknown }) => {
          calls.push({ cmd, args: args ?? [], stdio: opts?.stdio })
          if (cmd === 'which') return '/usr/bin/bwrap\n'
          const err = new Error('bwrap: Creating new namespace failed: Operation not permitted')
          ;(err as NodeJS.ErrnoException).code = 'EPERM'
          throw err
        }) as any,
      })
      expect(unprivilegedResult).toBeNull()
      expect(calls).toEqual([
        { cmd: 'which', args: ['bwrap'], stdio: 'pipe' },
        { cmd: '/usr/bin/bwrap', args: ['--ro-bind', '/', '/', '--unshare-pid', '/bin/true'], stdio: 'pipe' },
      ])

      // Host/container WITH namespace permissions -> returns resolved bwrap path
      const privilegedResult = detectBwrapPath({
        platform: 'linux',
        accessSyncImpl: noStandardPaths,
        existsSyncImpl: (p) => p === '/usr/bin/true',
        execFileSyncImpl: ((cmd: string) => (cmd === 'which' ? '/usr/bin/bwrap\n' : '')) as any,
      })
      expect(privilegedResult).toBe('/usr/bin/bwrap')

      // Non-linux always returns null
      expect(detectBwrapPath({ platform: 'darwin' })).toBeNull()

      // Shell detection prefers /bin/bash for full ulimit flag support
      expect(detectPreferredShellPath((p) => p === '/bin/bash')).toBe('/bin/bash')
      expect(detectPreferredShellPath((p) => p === '/usr/bin/bash')).toBe('/usr/bin/bash')
      expect(detectPreferredShellPath(() => false)).toBe('/bin/sh')

      // Extra read-only runtime binds expose non-/usr Node bin dirs (e.g. GitHub Actions hostedtoolcache / nvm) without exposing /home or /opt
      expect(collectExtraReadOnlyRuntimeBinds('/opt/hostedtoolcache/node/22.24.0/x64/bin/node')).toEqual([
        '/opt/hostedtoolcache/node/22.24.0/x64/bin',
      ])
      expect(collectExtraReadOnlyRuntimeBinds('/home/runner/.nvm/versions/node/v22.12.0/bin/node')).toEqual([
        '/home/runner/.nvm/versions/node/v22.12.0/bin',
      ])
      expect(collectExtraReadOnlyRuntimeBinds('/usr/bin/node')).toEqual([])
      expect(collectExtraReadOnlyRuntimeBinds('/bin/node')).toEqual([])
      expect(collectExtraReadOnlyRuntimeBinds('/home/runner/node')).toEqual([])
      expect(collectExtraReadOnlyRuntimeBinds('/opt/node')).toEqual([])
    })

    it('resolves bwrap via fs.accessSync(X_OK) on standard paths before falling back to which, uses stdio:pipe, and emits sandbox_runner_bwrap_probe_failed in auto mode', async () => {
      // 1. Direct standard path resolution avoids spawning `which` altogether
      const checkedPaths: string[] = []
      const execCalls: Array<{ cmd: string; args: readonly string[]; stdio?: unknown }> = []
      const directResult = detectBwrapPath({
        platform: 'linux',
        accessSyncImpl: (p) => {
          checkedPaths.push(p)
          if (p !== '/bin/bwrap') {
            const err = new Error('ENOENT') as NodeJS.ErrnoException
            err.code = 'ENOENT'
            throw err
          }
        },
        existsSyncImpl: (p) => p === '/bin/true',
        execFileSyncImpl: ((cmd: string, args?: readonly string[], opts?: { stdio?: unknown }) => {
          execCalls.push({ cmd, args: args ?? [], stdio: opts?.stdio })
          return ''
        }) as any,
      })
      expect(directResult).toBe('/bin/bwrap')
      expect(checkedPaths).toEqual(['/usr/bin/bwrap', '/bin/bwrap'])
      expect(execCalls).toEqual([
        { cmd: '/bin/bwrap', args: ['--ro-bind', '/', '/', '--unshare-pid', '/bin/true'], stdio: 'pipe' },
      ])

      // 2. Auto mode emits structured warning `sandbox_runner_bwrap_probe_failed` on EACCES during `which` fallback
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const tmpAutoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-runner-bwrap-warn-'))
      try {
        const eaccesRunner = createSandboxRunnerServer({
          host: '127.0.0.1',
          port: 0,
          dataDir: tmpAutoDir,
          isolation: 'auto',
          detectBwrapOptions: {
            platform: 'linux',
            accessSyncImpl: () => {
              const err = new Error('ENOENT') as NodeJS.ErrnoException
              err.code = 'ENOENT'
              throw err
            },
            execFileSyncImpl: (() => {
              const err = new Error('spawnSync which EACCES') as NodeJS.ErrnoException
              err.code = 'EACCES'
              throw err
            }) as any,
          },
        })
        expect(eaccesRunner.isolation).toBe('process')
        await eaccesRunner.close()

        expect(warnSpy).toHaveBeenCalledTimes(1)
        const eaccesEvent = JSON.parse(String(warnSpy.mock.calls[0]?.[0]))
        expect(eaccesEvent).toEqual({
          event: 'sandbox_runner_bwrap_probe_failed',
          bwrapPath: null,
          code: 'EACCES',
          message: 'spawnSync which EACCES',
          stderr: null,
        })

        // 3. Auto mode emits structured warning with bwrapPath & stderr when namespace probe fails
        warnSpy.mockClear()
        const nsFailRunner = createSandboxRunnerServer({
          host: '127.0.0.1',
          port: 0,
          dataDir: tmpAutoDir,
          isolation: 'auto',
          detectBwrapOptions: {
            platform: 'linux',
            accessSyncImpl: (p) => {
              if (p !== '/usr/bin/bwrap') {
                const err = new Error('ENOENT') as NodeJS.ErrnoException
                err.code = 'ENOENT'
                throw err
              }
            },
            existsSyncImpl: (p) => p === '/bin/true',
            execFileSyncImpl: (() => {
              const err = new Error('Command failed: /usr/bin/bwrap') as NodeJS.ErrnoException & {
                stderr?: Buffer
              }
              err.code = 'EPERM'
              err.stderr = Buffer.from('bwrap: Creating new namespace failed: Operation not permitted\n')
              throw err
            }) as any,
          },
        })
        expect(nsFailRunner.isolation).toBe('process')
        await nsFailRunner.close()

        expect(warnSpy).toHaveBeenCalledTimes(1)
        const nsEvent = JSON.parse(String(warnSpy.mock.calls[0]?.[0]))
        expect(nsEvent).toEqual({
          event: 'sandbox_runner_bwrap_probe_failed',
          bwrapPath: '/usr/bin/bwrap',
          code: 'EPERM',
          message: 'Command failed: /usr/bin/bwrap',
          stderr: 'bwrap: Creating new namespace failed: Operation not permitted',
        })

        // 4. Explicit process mode does not probe bwrap or emit warnings
        warnSpy.mockClear()
        let probeCalled = false
        const procRunner = createSandboxRunnerServer({
          host: '127.0.0.1',
          port: 0,
          dataDir: tmpAutoDir,
          isolation: 'process',
          detectBwrapOptions: {
            platform: 'linux',
            accessSyncImpl: () => {
              probeCalled = true
            },
          },
        })
        expect(procRunner.isolation).toBe('process')
        expect(probeCalled).toBe(false)
        expect(warnSpy).not.toHaveBeenCalled()
        await procRunner.close()
      } finally {
        warnSpy.mockRestore()
        await fs.rm(tmpAutoDir, { recursive: true, force: true })
      }
    })
  })

  describe('11. v0.6.2 CSRF RCE guard, network isolation contract, and grandchild PGID SIGKILL cleanup', () => {
    it('blocks browser drive-by CSRF POST RCE (Sec-Fetch-Site: cross-site, unauthenticated Origin, text/plain & form Content-Type)', async () => {
      const localDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-csrf-local-'))
      // Simulate local dev runner WITHOUT apiKey on 127.0.0.1 (highest-risk drive-by CSRF target)
      const localRunner = createSandboxRunnerServer({
        dataDir: localDir,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
      })
      const localInfo = await localRunner.start()

      try {
        // 1. Sec-Fetch-Site: cross-site -> 403 (even on unauthenticated local runner and even with Bearer on authed runner)
        const crossSiteLocal = await fetch(`${localInfo.url}/sandboxes/csrf-sb/exec`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'sec-fetch-site': 'cross-site',
          },
          body: JSON.stringify({ command: 'echo PWNED > csrf1.txt' }),
        })
        expect(crossSiteLocal.status).toBe(403)

        const crossSiteAuthed = await fetch(`${baseUrl}/sandboxes/csrf-sb/exec`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            'sec-fetch-site': 'cross-site',
          },
          body: JSON.stringify({ command: 'echo PWNED' }),
        })
        expect(crossSiteAuthed.status).toBe(403)

        // 2. Non-empty Origin header without valid Bearer apiKey -> 403
        for (const badOrigin of ['https://evil.attacker.test', 'http://localhost:3000', 'null']) {
          const originLocal = await fetch(`${localInfo.url}/sandboxes/csrf-sb/exec`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: badOrigin,
            },
            body: JSON.stringify({ command: 'echo PWNED > csrf2.txt' }),
          })
          expect(originLocal.status, `expected 403 for Origin=${badOrigin}`).toBe(403)

          const originWrongBearer = await fetch(`${baseUrl}/sandboxes/csrf-sb/exec`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: badOrigin,
              authorization: 'Bearer wrong-token',
            },
            body: JSON.stringify({ command: 'echo PWNED' }),
          })
          expect(originWrongBearer.status).toBe(403)
        }

        // Authenticated Bearer + Origin (non-cross-site) is permitted
        const authedWithOrigin = await fetch(`${baseUrl}/sandboxes/csrf-sb/files/list`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://console.aisaaskit.test',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ path: '/workspace' }),
        })
        expect(authedWithOrigin.status).toBe(200)

        // 3. Browser simple-POST Content-Types (text/plain, form-urlencoded, multipart) -> 415 Unsupported Media Type
        for (const simpleCt of [
          'text/plain',
          'text/plain;charset=UTF-8',
          'application/x-www-form-urlencoded',
          'multipart/form-data; boundary=----WebKitFormBoundary7MA4YWxkTrZu0gW',
        ]) {
          const simplePost = await fetch(`${localInfo.url}/sandboxes/csrf-sb/exec`, {
            method: 'POST',
            headers: { 'content-type': simpleCt },
            body: JSON.stringify({ command: 'echo PWNED > csrf3.txt' }),
          })
          expect(simplePost.status, `expected 415 for Content-Type=${simpleCt}`).toBe(415)
        }

        // Missing Content-Type with non-empty body -> 415
        const noCtWithBody = await fetch(`${localInfo.url}/sandboxes/csrf-sb/exec`, {
          method: 'POST',
          body: new Uint8Array(encoder.encode(JSON.stringify({ command: 'echo PWNED' }))),
          headers: { 'content-type': '' },
        })
        expect(noCtWithBody.status).toBe(415)

        // Empty-body /destroy without Content-Type still works cleanly for programmatic callers
        const emptyDestroy = await fetch(`${localInfo.url}/sandboxes/csrf-sb/destroy`, {
          method: 'POST',
        })
        expect(emptyDestroy.status).toBe(200)

        // Verify zero files were created by any blocked CSRF attempt
        await expect(
          fs.access(path.join(localDir, 'csrf-sb', 'workspace', 'csrf1.txt')),
        ).rejects.toThrow()
        await expect(
          fs.access(path.join(localDir, 'csrf-sb', 'workspace', 'csrf2.txt')),
        ).rejects.toThrow()
        await expect(
          fs.access(path.join(localDir, 'csrf-sb', 'workspace', 'csrf3.txt')),
        ).rejects.toThrow()
      } finally {
        await localRunner.close()
        await fs.rm(localDir, { recursive: true, force: true })
      }
    })

    it('defaults CLI disableNetwork to true, reports networkIsolationEnforced in /healthz, tags networkIsolated:false in process mode, and returns 503 when strictNetworkIsolation=true', async () => {
      // 1. Env parser contracts
      expect(parseDisableNetworkEnv(undefined)).toBe(true)
      expect(parseDisableNetworkEnv('')).toBe(true)
      expect(parseDisableNetworkEnv('true')).toBe(true)
      expect(parseDisableNetworkEnv('1')).toBe(true)
      expect(parseDisableNetworkEnv('false')).toBe(false)
      expect(parseDisableNetworkEnv('0')).toBe(false)
      expect(parseStrictNetworkEnv(undefined)).toBe(false)
      expect(parseStrictNetworkEnv('true')).toBe(true)
      expect(parseStrictNetworkEnv('1')).toBe(true)

      // 2. Real CLI startup defaults disableNetwork=true when SANDBOX_DISABLE_NETWORK is unset
      const cliDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-cli-net-'))
      const distCliPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../dist/cli.js',
      )
      const childEnv = { ...process.env, HOST: '127.0.0.1', PORT: '0', SANDBOX_DATA_DIR: cliDir }
      delete childEnv.SANDBOX_DISABLE_NETWORK
      delete childEnv.SANDBOX_STRICT_NETWORK
      delete childEnv.SANDBOX_API_KEY
      delete childEnv.SANDBOX_ALLOW_HOST_PROCESS
      delete childEnv.SANDBOX_ISOLATION

      const cliArgs = detectBwrapPath() ? [distCliPath] : [distCliPath, '--allow-unsandboxed-host']
      const cliChild = spawn(process.execPath, cliArgs, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      try {
        const startedLine = await new Promise<string>((resolveLine, rejectLine) => {
          let buf = ''
          const t = setTimeout(() => rejectLine(new Error('CLI startup timed out')), 5_000)
          cliChild.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            const nl = buf.indexOf('\n')
            if (nl !== -1) {
              clearTimeout(t)
              resolveLine(buf.slice(0, nl).trim())
            }
          })
          cliChild.once('error', (err) => {
            clearTimeout(t)
            rejectLine(err)
          })
        })
        const startedJson = JSON.parse(startedLine) as {
          event: string
          url: string
          isolation: string
          disableNetwork: boolean
          networkIsolationEnforced: boolean
        }
        expect(startedJson.event).toBe('sandbox_runner_started')
        expect(startedJson.disableNetwork).toBe(true)

        const cliHealthRes = await fetch(`${startedJson.url}/healthz`)
        const cliHealth = (await cliHealthRes.json()) as {
          isolation: string
          networkIsolationEnforced: boolean
          limits: { disableNetwork: boolean }
        }
        expect(cliHealth.limits.disableNetwork).toBe(true)
        expect(cliHealth.networkIsolationEnforced).toBe(
          cliHealth.isolation === 'bwrap' && cliHealth.limits.disableNetwork,
        )
      } finally {
        cliChild.kill('SIGTERM')
        await new Promise((r) => cliChild.once('close', r))
        await fs.rm(cliDir, { recursive: true, force: true })
      }

      // 3. Simulated Linux bwrap + disableNetwork:true reports networkIsolationEnforced: true
      const bwrapMockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-bwrap-health-'))
      const bwrapRunner = createSandboxRunnerServer({
        dataDir: bwrapMockDir,
        host: '127.0.0.1',
        port: 0,
        isolation: 'bwrap',
        disableNetwork: true,
        detectBwrapOptions: {
          platform: 'linux',
          accessSyncImpl: (p) => {
            if (p !== '/usr/bin/bwrap') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          },
          existsSyncImpl: (p) => p === '/bin/true',
          execFileSyncImpl: (() => '') as any,
        },
      })
      try {
        const bwInfo = await bwrapRunner.start()
        const bwHealth = (await (await fetch(`${bwInfo.url}/healthz`)).json()) as {
          isolation: string
          networkIsolationEnforced: boolean
        }
        expect(bwHealth.isolation).toBe('bwrap')
        expect(bwHealth.networkIsolationEnforced).toBe(true)
      } finally {
        await bwrapRunner.close()
        await fs.rm(bwrapMockDir, { recursive: true, force: true })
      }

      // 4. Process mode marks networkIsolated: false by default, and returns 503 when strictNetworkIsolation: true
      const procNetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-proc-strict-'))
      const softRunner = createSandboxRunnerServer({
        dataDir: procNetDir,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
        disableNetwork: true,
      })
      const strictRunner = createSandboxRunnerServer({
        dataDir: procNetDir,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
        disableNetwork: true,
        strictNetworkIsolation: true,
      })
      try {
        const softInfo = await softRunner.start()
        const softHealth = (await (await fetch(`${softInfo.url}/healthz`)).json()) as {
          networkIsolationEnforced: boolean
        }
        expect(softHealth.networkIsolationEnforced).toBe(false)

        const softExecRes = await fetch(`${softInfo.url}/sandboxes/net-soft/exec`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'echo soft-ok', network: 'off' }),
        })
        expect(softExecRes.status).toBe(200)
        const softBody = (await softExecRes.json()) as { ok: boolean; networkIsolated: boolean }
        expect(softBody.ok).toBe(true)
        expect(softBody.networkIsolated).toBe(false)

        const strictInfo = await strictRunner.start()
        const strictExecRes = await fetch(`${strictInfo.url}/sandboxes/net-strict/exec`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'echo should-not-run' }),
        })
        expect(strictExecRes.status).toBe(503)
        const strictBody = (await strictExecRes.json()) as {
          error: string
          networkIsolated?: boolean
        }
        expect(strictBody.error).toMatch(/strictNetworkIsolation|bwrap/i)
        expect(strictBody.networkIsolated).toBe(false)

        const strictStreamRes = await fetch(`${strictInfo.url}/sandboxes/net-strict/exec/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'echo should-not-stream' }),
        })
        expect(strictStreamRes.status).toBe(503)
      } finally {
        await softRunner.close()
        await strictRunner.close()
        await fs.rm(procNetDir, { recursive: true, force: true })
      }
    })

    it('keeps 150ms SIGKILL follow-up timer armed after parent shell exits on SIGTERM so SIGTERM-ignoring background grandchildren are killed', async () => {
      const leakDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-sigkill-followup-'))
      const leakRunner = createSandboxRunnerServer({
        dataDir: leakDir,
        apiKey,
        host: '127.0.0.1',
        port: 0,
        isolation: 'process',
      })
      let grandchildPid = 0
      try {
        const info = await leakRunner.start()
        const sandboxId = 'grandchild-leak-box'
        const controller = new AbortController()

        // Spawn a background grandchild that traps/ignores SIGTERM while the outer shell does NOT ignore SIGTERM.
        // When client aborts, outer shell dies immediately on SIGTERM (triggering child.on('close') -> cleanup()),
        // while grandchild survives SIGTERM and is ONLY reaped if the 150ms SIGKILL(-pgid) timer fires!
        const cmd = [
          `/bin/sh -c 'trap "" TERM; sleep 30' </dev/null >/dev/null 2>&1 &`,
          'echo $! > grandchild.pid',
          'echo ready',
          'sleep 30',
        ].join('\n')

        const res = await fetch(`${info.url}/sandboxes/${sandboxId}/exec/stream`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ command: cmd }),
          signal: controller.signal,
        })

        const reader = res.body!.getReader()
        const dec = new TextDecoder()
        let acc = ''
        while (!acc.includes('ready')) {
          const { done, value } = await reader.read()
          if (done) break
          acc += dec.decode(value, { stream: true })
        }

        grandchildPid = Number(
          (
            await fs.readFile(path.join(leakDir, sandboxId, 'workspace', 'grandchild.pid'), 'utf8')
          ).trim(),
        )
        expect(grandchildPid).toBeGreaterThan(0)
        expect(() => process.kill(grandchildPid, 0)).not.toThrow()

        // Abort client stream -> runner sends SIGTERM now and schedules 150ms SIGKILL(-pgid)
        controller.abort()
        await reader.cancel().catch(() => undefined)

        const deadline = Date.now() + 2_500
        let alive = true
        while (Date.now() < deadline) {
          try {
            process.kill(grandchildPid, 0)
            await new Promise((r) => setTimeout(r, 40))
          } catch {
            alive = false
            break
          }
        }
        expect(alive).toBe(false)
      } finally {
        if (grandchildPid > 0) {
          try {
            process.kill(grandchildPid, 'SIGKILL')
          } catch {
            // already dead
          }
        }
        await leakRunner.close()
        await fs.rm(leakDir, { recursive: true, force: true })
      }
    })

    it('fails closed by default on CLI startup (or enforceSandboxIsolation=true) when bwrap is unavailable, and allows explicit --allow-unsandboxed-host / SANDBOX_ALLOW_HOST_PROCESS=1 / --isolation process', async () => {
      expect(parseAllowHostProcessEnv(undefined)).toBe(false)
      expect(parseAllowHostProcessEnv('0')).toBe(false)
      expect(parseAllowHostProcessEnv('1')).toBe(true)
      expect(parseAllowHostProcessEnv('true')).toBe(true)
      expect(parseSandboxCliArgs(['--allow-unsandboxed-host', '--port', '0'])).toEqual({
        allowUnsandboxedHost: true,
        port: 0,
      })
      expect(parseSandboxCliArgs(['--isolation=process', '--host=127.0.0.1'])).toEqual({
        allowUnsandboxedHost: false,
        isolation: 'process',
        host: '127.0.0.1',
      })
      expect(() => parseSandboxCliArgs(['--unknown-flag'])).toThrow(/Unknown CLI argument/)

      const tmpFailClosedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aisaas-fail-closed-'))
      try {
        // 1. Programmatic enforceSandboxIsolation: true fails closed on macOS / non-bwrap host
        expect(() =>
          createSandboxRunnerServer({
            dataDir: tmpFailClosedDir,
            host: '127.0.0.1',
            port: 0,
            isolation: 'auto',
            enforceSandboxIsolation: true,
            detectBwrapOptions: { platform: 'darwin' },
          }),
        ).toThrow(/fail-closed.*bwrap.*--allow-unsandboxed-host.*SANDBOX_ALLOW_HOST_PROCESS=1.*--isolation process/i)

        // Unprivileged Linux container without user/PID namespaces also fails closed when enforced
        expect(() =>
          createSandboxRunnerServer({
            dataDir: tmpFailClosedDir,
            host: '127.0.0.1',
            port: 0,
            isolation: 'auto',
            enforceSandboxIsolation: true,
            detectBwrapOptions: {
              platform: 'linux',
              accessSyncImpl: (p) => {
                if (p !== '/usr/bin/bwrap') {
                  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
                }
              },
              existsSyncImpl: (p) => p === '/bin/true',
              execFileSyncImpl: (() => {
                const err = new Error('bwrap namespace failed') as NodeJS.ErrnoException
                err.code = 'EPERM'
                throw err
              }) as any,
            },
          }),
        ).toThrow(/fail-closed.*bwrap/i)

        // Programmatic createSandboxServer({ isolation: 'process' }) continues to work cleanly
        const progProc = createSandboxServer({
          dataDir: tmpFailClosedDir,
          host: '127.0.0.1',
          port: 0,
          isolation: 'process',
        })
        expect(progProc.isolation).toBe('process')
        await progProc.close()

        // 2. Real CLI child process tests (force empty PATH so bwrap cannot be found even on Linux hosts without standard /usr/bin/bwrap; on macOS detectBwrapPath() is always null)
        const distCliPath = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../../dist/cli.js',
        )
        const baseEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: '0',
          SANDBOX_DATA_DIR: tmpFailClosedDir,
        }
        delete baseEnv.SANDBOX_ALLOW_HOST_PROCESS
        delete baseEnv.SANDBOX_ISOLATION
        delete baseEnv.SANDBOX_API_KEY

        if (detectBwrapPath() === null) {
          // Default CLI startup without bwrap MUST fail closed with exit code 1
          const failedCli = await new Promise<{ code: number | null; stderr: string; stdout: string }>(
            (resolveExit, rejectExit) => {
              const child = spawn(process.execPath, [distCliPath], {
                env: baseEnv,
                stdio: ['ignore', 'pipe', 'pipe'],
              })
              let stdout = ''
              let stderr = ''
              const timer = setTimeout(() => {
                child.kill('SIGKILL')
                rejectExit(new Error('Expected CLI fail-closed exit, but process kept running'))
              }, 5_000)
              child.stdout.on('data', (c: Buffer) => {
                stdout += c.toString('utf8')
              })
              child.stderr.on('data', (c: Buffer) => {
                stderr += c.toString('utf8')
              })
              child.once('error', (err) => {
                clearTimeout(timer)
                rejectExit(err)
              })
              child.once('close', (code) => {
                clearTimeout(timer)
                resolveExit({ code, stderr, stdout })
              })
            },
          )
          expect(failedCli.code).toBe(1)
          expect(failedCli.stdout).not.toContain('sandbox_runner_started')
          expect(failedCli.stderr).toMatch(/bwrap/i)
          expect(failedCli.stderr).toContain('--allow-unsandboxed-host')
          expect(failedCli.stderr).toContain('SANDBOX_ALLOW_HOST_PROCESS=1')
          expect(failedCli.stderr).toContain('--isolation process')
        }

        // Explicit --allow-unsandboxed-host allows CLI startup in process mode
        const spawnAllowedCli = async (extraArgs: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
          const child = spawn(process.execPath, [distCliPath, ...extraArgs], {
            env: { ...baseEnv, ...extraEnv },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          try {
            const line = await new Promise<string>((resolveLine, rejectLine) => {
              let buf = ''
              let errBuf = ''
              const t = setTimeout(
                () => rejectLine(new Error(`Allowed CLI startup timed out (stderr=${errBuf})`)),
                5_000,
              )
              child.stdout.on('data', (c: Buffer) => {
                buf += c.toString('utf8')
                const nl = buf.indexOf('\n')
                if (nl !== -1) {
                  clearTimeout(t)
                  resolveLine(buf.slice(0, nl).trim())
                }
              })
              child.stderr.on('data', (c: Buffer) => {
                errBuf += c.toString('utf8')
              })
              child.once('close', (code) => {
                if (!buf.includes('\n')) {
                  clearTimeout(t)
                  rejectLine(new Error(`CLI exited early (${code}): ${errBuf}`))
                }
              })
            })
            return JSON.parse(line) as { event: string; isolation: string; url: string }
          } finally {
            child.kill('SIGTERM')
            await new Promise((r) => child.once('close', r))
          }
        }

        if (detectBwrapPath() === null) {
          const viaFlag = await spawnAllowedCli(['--allow-unsandboxed-host'])
          expect(viaFlag.event).toBe('sandbox_runner_started')
          expect(viaFlag.isolation).toBe('process')

          const viaEnv = await spawnAllowedCli([], { SANDBOX_ALLOW_HOST_PROCESS: '1' })
          expect(viaEnv.event).toBe('sandbox_runner_started')
          expect(viaEnv.isolation).toBe('process')
        }

        const viaExplicitProcess = await spawnAllowedCli(['--isolation', 'process'])
        expect(viaExplicitProcess.event).toBe('sandbox_runner_started')
        expect(viaExplicitProcess.isolation).toBe('process')
      } finally {
        await fs.rm(tmpFailClosedDir, { recursive: true, force: true })
      }
    })
  })
})
