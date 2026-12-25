import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createCloudflareSandboxAdapter,
  createHttpSandboxAdapter,
  createSandboxTools,
} from '@aisaaskit/kit/sandbox'
import {
  createCloudflareR2Storage,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '@aisaaskit/kit/storage'
import { createR2WorkspaceFS } from '@aisaaskit/kit/workspace-fs'
import {
  createSandboxRunnerServer,
  detectBwrapPath,
  detectPreferredShellPath,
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

    it('syncs SANDBOX_RUNNER_VERSION to 0.3.33, probes bwrap namespace capability, and prefers /bin/bash for ulimit', () => {
      expect(SANDBOX_RUNNER_VERSION).toBe('0.3.33')

      // Docker container without CAP_SYS_ADMIN: `which bwrap` succeeds, namespace probe fails with EPERM -> null ('process' fallback)
      const calls: Array<{ cmd: string; args: readonly string[] }> = []
      const unprivilegedResult = detectBwrapPath({
        platform: 'linux',
        existsSyncImpl: (p) => p === '/bin/true',
        execFileSyncImpl: ((cmd: string, args?: readonly string[]) => {
          calls.push({ cmd, args: args ?? [] })
          if (cmd === 'which') return '/usr/bin/bwrap\n'
          const err = new Error('bwrap: Creating new namespace failed: Operation not permitted')
          ;(err as NodeJS.ErrnoException).code = 'EPERM'
          throw err
        }) as any,
      })
      expect(unprivilegedResult).toBeNull()
      expect(calls).toEqual([
        { cmd: 'which', args: ['bwrap'] },
        { cmd: '/usr/bin/bwrap', args: ['--ro-bind', '/', '/', '--unshare-pid', '/bin/true'] },
      ])

      // Host/container WITH namespace permissions -> returns resolved bwrap path
      const privilegedResult = detectBwrapPath({
        platform: 'linux',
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
    })
  })
})
