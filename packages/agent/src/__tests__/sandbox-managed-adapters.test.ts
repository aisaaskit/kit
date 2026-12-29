import { describe, expect, it, vi } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareNativeSandboxAdapter,
  createE2BSandboxAdapter,
  createHttpSandboxAdapter,
  createSandboxTools,
  type CloudflareContainerFilesLike,
  type CloudflareContainerLike,
  type CloudflareNativeSandboxClientLike,
  type E2BSandboxLike,
} from '../sandbox.js'
import {
  createCloudflareR2Storage,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '@aisaaskit/kit/storage'
import { createR2WorkspaceFS } from '../workspace-fs.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function createMockR2Bucket(): R2BucketLike & { keys(): string[]; bytes(key: string): Uint8Array | null } {
  const store = new Map<string, { bytes: Uint8Array; contentType?: string }>()
  return {
    keys: () => [...store.keys()].sort(),
    bytes: (key) => store.get(key)?.bytes ?? null,
    async put(key, value, options?: R2PutOptionsLike): Promise<R2ObjectLike> {
      const bytes =
        typeof value === 'string'
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(0)
      store.set(key, { bytes, contentType: options?.httpMetadata?.contentType })
      return {
        key,
        size: bytes.byteLength,
        etag: 'e1',
        uploaded: new Date('2026-12-23T00:00:00Z'),
        httpMetadata: options?.httpMetadata,
      }
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key,
        size: entry.bytes.byteLength,
        etag: 'e1',
        uploaded: new Date('2026-12-23T00:00:00Z'),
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
    },
    async head(key) {
      const entry = store.get(key)
      if (!entry) return null
      return { key, size: entry.bytes.byteLength, etag: 'e1', uploaded: new Date() }
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k)
    },
    async list(options) {
      const prefix = options?.prefix ?? ''
      const objects = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, entry]) => ({
          key,
          size: entry.bytes.byteLength,
          etag: 'e1',
          uploaded: new Date(),
        }))
      return { objects, truncated: false }
    },
  }
}

describe('createCloudflareNativeSandboxAdapter', () => {
  it('supports @cloudflare/sandbox 0.x client mode (exec, execStream, fs, binary, exposePort, syncToR2, destroy)', async () => {
    const files = new Map<string, Uint8Array>()
    const destroyed = vi.fn(async () => undefined)
    const client: CloudflareNativeSandboxClientLike = {
      async exec(command, options) {
        if (options?.stream && options.onOutput) {
          options.onOutput('stdout', 'part-1 ')
          options.onOutput('stderr', 'warn-1')
          options.onOutput('stdout', 'part-2')
          return { exitCode: 0, stdout: '', stderr: '', duration: 12 }
        }
        return { exitCode: 0, stdout: `ran:${command}@${options?.cwd}`, stderr: '', duration: 5 }
      },
      async readFile(path, options) {
        const bytes = files.get(path)
        if (!bytes) {
          const err = new Error(`ENOENT: ${path}`) as Error & { code?: string }
          err.code = 'ENOENT'
          throw err
        }
        if (options?.encoding === 'base64') {
          let bin = ''
          for (const b of bytes) bin += String.fromCharCode(b)
          return { content: btoa(bin), encoding: 'base64', size: bytes.byteLength }
        }
        return { content: decoder.decode(bytes), size: bytes.byteLength }
      },
      async writeFile(path, content, options) {
        if (options?.encoding === 'base64' && typeof content === 'string') {
          const bin = atob(content)
          const arr = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
          files.set(path, arr)
        } else if (typeof content === 'string') {
          files.set(path, encoder.encode(content))
        } else {
          files.set(path, new Uint8Array(content))
        }
      },
      async listFiles(dir) {
        const prefix = dir.endsWith('/') ? dir : `${dir}/`
        return [...files.entries()]
          .filter(([p]) => p.startsWith(prefix))
          .map(([p, bytes]) => ({ absolutePath: p, size: bytes.byteLength, type: 'file' }))
      },
      async deleteFile(path) {
        if (!files.delete(path)) {
          const err = new Error('ENOENT') as Error & { code?: string }
          err.code = 'ENOENT'
          throw err
        }
      },
      async exists(path) {
        return { exists: files.has(path) }
      },
      async exposePort(port) {
        return { url: `https://${port}-sb.sandbox.cf.example`, port }
      },
      destroy: destroyed,
    }

    const adapter = createCloudflareNativeSandboxAdapter({
      sandboxId: 'cf-native-1',
      sandbox: client,
      knownSecrets: ['cf-secret-token-xyz'],
    })

    // Text + edit + list + stat
    await adapter.fs.write('src/app.ts', 'const v = 1\n')
    const edited = await adapter.fs.edit('src/app.ts', [{ target: '1', replacement: '2' }])
    expect(edited.replacements).toBe(1)
    expect((await adapter.fs.read('src/app.ts')).content).toBe('const v = 2\n')
    expect((await adapter.fs.stat('src/app.ts'))?.size).toBe(12)
    expect((await adapter.fs.list()).map((f) => f.path)).toEqual(['src/app.ts'])

    // Binary round-trip
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    await adapter.fs.write('outputs/plot.png', png, { contentType: 'image/png' })
    const readPng = await adapter.fs.readBytes!('outputs/plot.png')
    expect(Array.from(readPng ?? [])).toEqual(Array.from(png))

    // Exec & streaming exec
    const res = await adapter.exec('echo hi', { cwd: 'src' })
    expect(res.stdout).toBe('ran:echo hi@/workspace/src')

    const chunks: string[] = []
    const streamRes = await adapter.execStream!('echo stream', {
      onStdout: (c) => chunks.push(`out:${c}`),
      onStderr: (c) => chunks.push(`err:${c}`),
    })
    expect(streamRes.stdout).toBe('part-1 part-2')
    expect(streamRes.stderr).toBe('warn-1')
    expect(chunks).toEqual(['out:part-1 ', 'err:warn-1', 'out:part-2'])

    // Expose port
    const exposed = await adapter.exposePort!(8080)
    expect(exposed).toEqual({ url: 'https://8080-sb.sandbox.cf.example', port: 8080 })

    // Sync to R2 preserves binary
    const bucket = createMockR2Bucket()
    const storage = createCloudflareR2Storage(bucket)
    const syncRes = await adapter.syncToR2!({
      storage,
      ownerId: 'u1',
      prefix: 'backup',
    })
    expect(syncRes.syncedFiles).toEqual(['outputs/plot.png', 'src/app.ts'])
    const r2Fs = createR2WorkspaceFS({ storage, ownerId: 'u1', prefix: 'backup' })
    expect(Array.from((await r2Fs.readBytes!('outputs/plot.png')) ?? [])).toEqual(Array.from(png))

    // Delete & destroy
    expect(await adapter.fs.delete('src/app.ts')).toBe(true)
    expect(await adapter.fs.delete('src/app.ts')).toBe(false)
    await adapter.destroy()
    expect(destroyed).toHaveBeenCalledTimes(1)
  })

  it('supports Cloudflare 1.0+ Durable Object ctx.container + Files mode with streaming and abort kill', async () => {
    const store = new Map<string, Uint8Array>()
    const killFn = vi.fn(async () => undefined)
    const destroyFn = vi.fn(async () => undefined)

    const container: CloudflareContainerLike = {
      async exec(argv) {
        const cmd = argv[2] ?? ''
        if (cmd.includes('stream-test')) {
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode('hello '))
                controller.enqueue(encoder.encode('container'))
                controller.close()
              },
            }),
            stderr: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode('note\n'))
                controller.close()
              },
            }),
            exitCode: Promise.resolve(0),
            kill: killFn,
          }
        }
        return {
          async output() {
            return { stdout: `ok:${cmd}`, stderr: '', exitCode: 0 }
          },
          kill: killFn,
        }
      },
      destroy: destroyFn,
    }

    const files: CloudflareContainerFilesLike = {
      async readFile(p) {
        const data = store.get(p)
        if (!data) throw new Error('ENOENT')
        return data
      },
      async writeFile(p, content) {
        store.set(p, typeof content === 'string' ? encoder.encode(content) : content)
      },
      async listFiles() {
        return [...store.entries()].map(([p, b]) => ({ path: p, size: b.byteLength }))
      },
      async deleteFile(p) {
        if (!store.delete(p)) throw new Error('ENOENT')
      },
    }

    const adapter = createCloudflareNativeSandboxAdapter({
      sandboxId: 'cf-do-1',
      container,
      files,
    })

    const outChunks: string[] = []
    const errChunks: string[] = []
    const streamRes = await adapter.execStream!('stream-test', {
      onStdout: (c) => outChunks.push(c),
      onStderr: (c) => errChunks.push(c),
    })
    expect(streamRes.exitCode).toBe(0)
    expect(streamRes.stdout).toBe('hello container')
    expect(streamRes.stderr).toBe('note\n')
    expect(outChunks).toEqual(['hello ', 'container'])
    expect(errChunks).toEqual(['note\n'])

    const plainRes = await adapter.exec('uname -a')
    expect(plainRes.stdout).toBe('ok:uname -a')

    // Redacts secrets if container.exec throws
    const failingAdapter = createCloudflareNativeSandboxAdapter({
      sandboxId: 'cf-do-fail',
      container: {
        async exec() {
          throw new Error('upstream auth failed with Bearer super-secret-9999')
        },
      },
      files,
      knownSecrets: ['super-secret-9999'],
    })
    await expect(failingAdapter.exec('ls')).rejects.toThrow(/\[REDACTED\]/)

    await adapter.destroy()
    expect(destroyFn).toHaveBeenCalledTimes(1)
  })
})

describe('createE2BSandboxAdapter', () => {
  it('lazily creates the E2B microVM, normalizes CommandExitError, streams output, and exposes ports', async () => {
    const store = new Map<string, Uint8Array>()
    const killFn = vi.fn(async () => undefined)
    let createdCount = 0

    const mockSandbox: E2BSandboxLike = {
      sandboxId: 'sbx-e2b-live-42',
      commands: {
        async run(cmd, opts) {
          if (cmd.includes('fail-cmd')) {
            const err = Object.assign(new Error('Command exited with status 2'), {
              exitCode: 2,
              stdout: 'partial',
              stderr: 'boom',
            })
            throw err
          }
          if (cmd.includes('secret-crash')) {
            throw new Error('E2B gateway error for key e2b_live_topsecret12345')
          }
          if (cmd.includes('stdio-mcp-server')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: {},
                  serverInfo: { name: 'e2b-mcp', version: '1.0.0' },
                },
              }),
              stderr: '',
            }
          }
          await opts?.onStdout?.('chunk-A ')
          await opts?.onStderr?.('err-A')
          await opts?.onStdout?.('chunk-B')
          return { exitCode: 0, stdout: 'chunk-A chunk-B', stderr: 'err-A' }
        },
      },
      files: {
        async read(p, opts) {
          const bytes = store.get(p)
          if (!bytes) throw new Error('ENOENT: not found')
          return opts?.format === 'bytes' ? bytes : decoder.decode(bytes)
        },
        async write(p, data) {
          if (typeof data === 'string') store.set(p, encoder.encode(data))
          else if (data instanceof Uint8Array) store.set(p, new Uint8Array(data))
          else store.set(p, new Uint8Array(data))
        },
        async list(dir) {
          const prefix = dir.endsWith('/') ? dir : `${dir}/`
          const seenDirs = new Set<string>()
          const entries: Array<{ name: string; path: string; type: string; size?: number }> = []
          for (const [fullPath, bytes] of store.entries()) {
            if (!fullPath.startsWith(prefix)) continue
            const rest = fullPath.slice(prefix.length)
            if (rest.includes('/')) {
              const sub = rest.split('/')[0]!
              const subPath = `${prefix}${sub}`
              if (!seenDirs.has(subPath)) {
                seenDirs.add(subPath)
                entries.push({ name: sub, path: subPath, type: 'dir' })
              }
            } else {
              entries.push({ name: rest, path: fullPath, type: 'file', size: bytes.byteLength })
            }
          }
          return entries
        },
        async exists(p) {
          return store.has(p)
        },
        async getInfo(p) {
          const b = store.get(p)
          return { name: p.split('/').pop()!, path: p, type: 'file', size: b?.byteLength ?? 0 }
        },
        async remove(p) {
          store.delete(p)
        },
      },
      getHost(port) {
        return `${port}-sbx-e2b-live-42.e2b.app`
      },
      kill: killFn,
    }

    const adapter = createE2BSandboxAdapter({
      sandboxId: 'lazy-e2b',
      sandbox: async () => {
        createdCount += 1
        return mockSandbox
      },
      knownSecrets: ['e2b_live_topsecret12345'],
    })

    // Lazy: not created yet, and destroy() before init does not spin up a VM
    expect(createdCount).toBe(0)
    expect(adapter.id).toBe('lazy-e2b')
    await adapter.destroy()
    expect(createdCount).toBe(0)
    expect(killFn).not.toHaveBeenCalled()

    // First real op initializes once
    await adapter.fs.write('nested/hello.txt', 'hello world')
    expect(createdCount).toBe(1)
    expect(adapter.id).toBe('sbx-e2b-live-42')

    const listed = await adapter.fs.list()
    expect(listed.map((f) => f.path)).toEqual(['nested/hello.txt'])

    // Binary write + readBytes
    const bin = new Uint8Array([0, 1, 2, 255, 254])
    await adapter.fs.write('outputs/data.bin', bin)
    expect(Array.from((await adapter.fs.readBytes!('outputs/data.bin')) ?? [])).toEqual(Array.from(bin))

    // Non-zero exit normalized from CommandExitError
    const failRes = await adapter.exec('fail-cmd')
    expect(failRes.exitCode).toBe(2)
    expect(failRes.stdout).toBe('partial')
    expect(failRes.stderr).toBe('boom')

    // Streaming
    const streamed: string[] = []
    const okRes = await adapter.execStream!('echo ok', {
      onStdout: (c) => streamed.push(`out:${c}`),
      onStderr: (c) => streamed.push(`err:${c}`),
    })
    expect(okRes.exitCode).toBe(0)
    expect(streamed).toEqual(['out:chunk-A ', 'err:err-A', 'out:chunk-B'])

    // Secret redaction on crash
    try {
      await adapter.exec('secret-crash')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(AisaasError)
      expect((err as Error).message).not.toContain('e2b_live_topsecret12345')
      expect((err as Error).message).toContain('[REDACTED]')
    }

    // exposePort uses getHost()
    expect(await adapter.exposePort!(3000)).toEqual({
      url: 'https://3000-sbx-e2b-live-42.e2b.app',
      port: 3000,
    })

    // bridgeStdioMcp works via wrapped stdin
    const mcp = adapter.bridgeStdioMcp!({ name: 'e2b-mcp', command: 'stdio-mcp-server' })
    const initRes = await mcp.initialize()
    expect(initRes.serverInfo?.name).toBe('e2b-mcp')

    // createSandboxTools integrates cleanly
    const tools = createSandboxTools(adapter, { requireExecApproval: true })
    expect(tools.some((t) => t.name === 'bash_exec')).toBe(true)
    expect(tools.some((t) => t.name === 'sandbox_expose_port')).toBe(true)

    // Destroy kills the initialized sandbox and resets cache so subsequent calls can lazily re-init
    await adapter.destroy()
    expect(killFn).toHaveBeenCalledTimes(1)
  })

  it('bounds E2B streamed output to maxBufferBytes, aborts promptly on AbortSignal, and deduplicates concurrent CF Native factory calls', async () => {
    const e2bAdapter = createE2BSandboxAdapter({
      sandboxId: 'sbx-e2b-bounds',
      sandbox: {
        sandboxId: 'sbx-e2b-bounds',
        commands: {
          async run(cmd, opts) {
            if (cmd === 'flood') {
              opts?.onStdout?.('X'.repeat(200))
              opts?.onStdout?.('Y'.repeat(200))
              return { exitCode: 0, stdout: '', stderr: '' }
            }
            // Simulate long-running command for abort test
            await new Promise((r) => setTimeout(r, 5000))
            return { exitCode: 0, stdout: 'too-late', stderr: '' }
          },
        },
        files: {
          async read() {
            return ''
          },
          async write() {},
          async list() {
            return []
          },
          async exists() {
            return false
          },
          async remove() {},
        },
        async kill() {},
      },
    })

    // 1. maxBufferBytes cap prevents Worker OOM
    const floodRes = await e2bAdapter.execStream!('flood', { maxBufferBytes: 64 })
    expect(Buffer.byteLength(floodRes.stdout, 'utf8')).toBeLessThanOrEqual(64)

    // 2. AbortSignal returns cancelled=true promptly without waiting 5s
    const ac = new AbortController()
    setTimeout(() => ac.abort('stop'), 50)
    const started = Date.now()
    const abortRes = await e2bAdapter.execStream!('slow', { signal: ac.signal })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(abortRes.cancelled).toBe(true)

    // 3. Concurrent CF Native init deduplicates factory calls and resets on destroy()
    let cfInitCalls = 0
    let cfDestroys = 0
    const cfAdapter = createCloudflareNativeSandboxAdapter({
      sandboxId: 'sbx-cf-dedup',
      sandbox: async () => {
        cfInitCalls += 1
        await new Promise((r) => setTimeout(r, 20))
        return {
          async exec(cmd) {
            return { exitCode: 0, stdout: `ok:${cmd}`, stderr: '', duration: 1 }
          },
          async readFile() {
            return { content: '', size: 0 }
          },
          async writeFile() {},
          async destroy() {
            cfDestroys += 1
          },
        }
      },
    })

    await Promise.all([cfAdapter.exec('a'), cfAdapter.exec('b')])
    expect(cfInitCalls).toBe(1)

    await cfAdapter.destroy()
    expect(cfDestroys).toBe(1)

    // Re-init cleanly after destroy()
    await cfAdapter.exec('c')
    expect(cfInitCalls).toBe(2)
  })
})

describe('P1-03: Sandbox Runner & Agent Terminal State Parity (HTTP JSON vs SSE)', () => {
  const makeSseResponse = (chunks: Array<string | Uint8Array>, throwAfterChunks?: Error) => {
    let idx = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx < chunks.length) {
            const part = chunks[idx++]!
            controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part)
            return
          }
          if (throwAfterChunks) {
            controller.error(throwAfterChunks)
          } else {
            controller.close()
          }
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
    )
  }

  it('preserves truncated=true on SSE final exit frame with exitCode=0 and propagates to bash_exec', async () => {
    const adapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-trunc',
      fetchImpl: (async () =>
        makeSseResponse([
          'event: stdout\ndata: {"chunk":"abc"}\n\n',
          'event: exit\ndata: {"ok":true,"status":"completed","exitCode":0,"durationMs":12,"timedOut":false,"cancelled":false,"canceled":false,"truncated":true,"stdoutTruncated":true,"stderrTruncated":false}\n\n',
        ])) as unknown as typeof fetch,
    })

    const res = await adapter.execStream!('echo abc')
    expect(res).toMatchObject({
      ok: true,
      status: 'completed',
      exitCode: 0,
      stdout: 'abc',
      stderr: '',
      durationMs: 12,
      timedOut: false,
      cancelled: false,
      canceled: false,
      truncated: true,
      stdoutTruncated: true,
      stderrTruncated: false,
    })

    // bash_exec MUST retain truncated=true even when stdout.length < maxOutputChars
    const tools = createSandboxTools(adapter, { maxOutputChars: 1000 })
    const bashTool = tools.find((t) => t.name === 'bash_exec')!
    const toolOut = (await bashTool.execute({ command: 'echo abc' })) as Record<string, unknown>
    expect(toolOut).toMatchObject({
      ok: true,
      status: 'completed',
      exit_code: 0,
      truncated: true,
      stdout_truncated: true,
      stderr_truncated: false,
    })
  })

  it('flags missing exitCode in JSON or SSE responses as protocol_error with exitCode=null and ok=false (never defaults to 0)', async () => {
    const jsonMissingAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-missing-json',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ stdout: 'partial', stderr: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    })
    const jsonRes = await jsonMissingAdapter.exec('echo partial')
    expect(jsonRes.exitCode).toBeNull()
    expect(jsonRes.ok).toBe(false)
    expect(jsonRes.status).toBe('protocol_error')
    expect(jsonRes.stdout).toBe('partial')
    expect(jsonRes.error).toMatch(/exitCode/i)

    const sseMissingExitCode = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-missing-sse',
      fetchImpl: (async () =>
        makeSseResponse([
          'event: stdout\ndata: {"chunk":"partial"}\n\n',
          'event: exit\ndata: {"durationMs":9,"timedOut":false,"cancelled":false}\n\n',
        ])) as unknown as typeof fetch,
    })
    const sseRes = await sseMissingExitCode.execStream!('echo partial')
    expect(sseRes.exitCode).toBeNull()
    expect(sseRes.ok).toBe(false)
    expect(sseRes.status).toBe('protocol_error')
    expect(sseRes.stdout).toBe('partial')

    const malformedJsonAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-bad-json',
      fetchImpl: (async () =>
        new Response('{not-valid-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    })
    const badJsonRes = await malformedJsonAdapter.exec('echo bad')
    expect(badJsonRes.exitCode).toBeNull()
    expect(badJsonRes.ok).toBe(false)
    expect(badJsonRes.status).toBe('protocol_error')
  })

  it('handles chunked UTF-8 SSE frames, stream interruption (missing exit), and duplicate terminal frames safely', async () => {
    // 1. Multi-chunk split mid-UTF8 & mid-line with CRLF and ping comments
    const fullSse =
      ': ping\r\n\r\n' +
      'event: stdout\r\ndata: {"chunk":"你好🚀"}\r\n\r\n' +
      'event: stderr\r\ndata: {"chunk":"warn"}\r\n\r\n' +
      'event: exit\r\ndata: {"exitCode":0,"durationMs":7,"timedOut":false,"cancelled":false,"truncated":false}\r\n\r\n'
    const rawBytes = encoder.encode(fullSse)
    const tinySlices: Uint8Array[] = []
    for (let i = 0; i < rawBytes.byteLength; i += 3) {
      tinySlices.push(rawBytes.subarray(i, Math.min(rawBytes.byteLength, i + 3)))
    }
    const chunkedAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-chunked',
      fetchImpl: (async () => makeSseResponse(tinySlices)) as unknown as typeof fetch,
    })
    const chunkedRes = await chunkedAdapter.execStream!('echo utf8')
    expect(chunkedRes).toMatchObject({
      ok: true,
      status: 'completed',
      exitCode: 0,
      stdout: '你好🚀',
      stderr: 'warn',
      truncated: false,
    })

    // 2. Clean EOF without terminal exit frame -> incomplete (exitCode: null, ok: false)
    const missingExitAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-no-exit',
      fetchImpl: (async () =>
        makeSseResponse(['event: stdout\ndata: {"chunk":"half-written"}\n\n'])) as unknown as typeof fetch,
    })
    const missingExitRes = await missingExitAdapter.execStream!('long-job')
    expect(missingExitRes.exitCode).toBeNull()
    expect(missingExitRes.ok).toBe(false)
    expect(missingExitRes.status).toBe('incomplete')
    expect(missingExitRes.stdout).toBe('half-written')

    // 3. Mid-stream read error -> incomplete (exitCode: null, ok: false) with partial output
    const interruptedAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-interrupted',
      fetchImpl: (async () =>
        makeSseResponse(
          ['event: stdout\ndata: {"chunk":"before-drop"}\n\n'],
          new Error('connection reset by peer'),
        )) as unknown as typeof fetch,
    })
    const interruptedRes = await interruptedAdapter.execStream!('stream-drop')
    expect(interruptedRes.exitCode).toBeNull()
    expect(interruptedRes.ok).toBe(false)
    expect(interruptedRes.status).toBe('incomplete')
    expect(interruptedRes.stdout).toBe('before-drop')
    expect(interruptedRes.error).toMatch(/interrupted|connection reset/i)

    // 4. Duplicate terminal exit frames (e.g. exit 1 followed by spoofed exit 0) -> protocol_error (exitCode: null, ok: false)
    const dupExitAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-dup-exit',
      fetchImpl: (async () =>
        makeSseResponse([
          'event: stdout\ndata: {"chunk":"out"}\n\n',
          'event: exit\ndata: {"exitCode":1,"durationMs":5,"timedOut":false,"cancelled":false}\n\n',
          'event: exit\ndata: {"exitCode":0,"durationMs":6,"timedOut":false,"cancelled":false}\n\n',
        ])) as unknown as typeof fetch,
    })
    const dupRes = await dupExitAdapter.execStream!('flaky-cmd')
    expect(dupRes.exitCode).toBeNull()
    expect(dupRes.ok).toBe(false)
    expect(dupRes.status).toBe('protocol_error')
    expect(dupRes.error).toMatch(/duplicate terminal/i)
  })

  it('maintains 1:1 HTTP JSON vs SSE parity across non-zero exit, timeout, cancellation, and client-truncated large output', async () => {
    const scenarios = [
      {
        name: 'non-zero',
        payload: {
          ok: false,
          status: 'failed',
          exitCode: 42,
          durationMs: 18,
          timedOut: false,
          cancelled: false,
          canceled: false,
          truncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        },
        stdout: 'some out',
        stderr: 'fatal err',
      },
      {
        name: 'timeout',
        payload: {
          ok: false,
          status: 'timed_out',
          exitCode: 124,
          durationMs: 500,
          timedOut: true,
          cancelled: false,
          canceled: false,
          truncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        },
        stdout: 'started',
        stderr: '',
      },
      {
        name: 'canceled',
        payload: {
          ok: false,
          status: 'canceled',
          exitCode: null,
          durationMs: 55,
          timedOut: false,
          cancelled: true,
          canceled: true,
          truncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        },
        stdout: 'partial',
        stderr: '',
      },
      {
        name: 'truncated-exit-0',
        payload: {
          ok: true,
          status: 'completed',
          exitCode: 0,
          durationMs: 33,
          timedOut: false,
          cancelled: false,
          canceled: false,
          truncated: true,
          stdoutTruncated: true,
          stderrTruncated: false,
        },
        stdout: 'X'.repeat(64),
        stderr: '',
      },
    ] as const

    for (const sc of scenarios) {
      const parityAdapter = createHttpSandboxAdapter({
        baseUrl: 'https://runner.local',
        sandboxId: `sb-${sc.name}`,
        fetchImpl: (async (url: string) => {
          if (String(url).endsWith('/exec/stream')) {
            const frames: string[] = []
            if (sc.stdout) frames.push(`event: stdout\ndata: ${JSON.stringify({ chunk: sc.stdout })}\n\n`)
            if (sc.stderr) frames.push(`event: stderr\ndata: ${JSON.stringify({ chunk: sc.stderr })}\n\n`)
            frames.push(`event: exit\ndata: ${JSON.stringify(sc.payload)}\n\n`)
            return makeSseResponse(frames)
          }
          return new Response(
            JSON.stringify({ ...sc.payload, stdout: sc.stdout, stderr: sc.stderr }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }) as unknown as typeof fetch,
      })

      const httpRes = await parityAdapter.exec('run')
      const sseRes = await parityAdapter.execStream!('run')
      expect(sseRes, `1:1 parity mismatch on ${sc.name}`).toEqual(httpRes)
    }

    // Client-side maxBufferBytes cap ALSO marks truncated: true while preserving exitCode: 0
    const capAdapter = createHttpSandboxAdapter({
      baseUrl: 'https://runner.local',
      sandboxId: 'sb-client-cap',
      fetchImpl: (async () =>
        makeSseResponse([
          `event: stdout\ndata: ${JSON.stringify({ chunk: 'A'.repeat(100) })}\n\n`,
          'event: exit\ndata: {"exitCode":0,"durationMs":4,"timedOut":false,"cancelled":false,"truncated":false}\n\n',
        ])) as unknown as typeof fetch,
    })
    const capped = await capAdapter.execStream!('yes', { maxBufferBytes: 32 })
    expect(capped.exitCode).toBe(0)
    expect(capped.ok).toBe(true)
    expect(capped.status).toBe('completed')
    expect(capped.truncated).toBe(true)
    expect(capped.stdoutTruncated).toBe(true)
    expect(Buffer.byteLength(capped.stdout, 'utf8')).toBeLessThanOrEqual(32)
  })
})
