import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { runCli } from '../index.js'
import { runBusinessJourney } from '../services/project/business-journey.js'
import { auditHtmlDocument } from '../services/project/seo-audit.js'

it('checks both HTTP robots headers and meta directives against the target environment', async () => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/hidden')) res.setHeader('X-Robots-Tag', 'NoIndex, nofollow')
    res.end('<title>Example</title><meta name="robots" content="index, follow">')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('Missing port')
    const smoke = async (path: string, env: string) => {
      const url = 'http://127.0.0.1:' + addr.port + path
      const result = await runCli(['project', 'qa', 'smoke', '--url', url, '--env', env, '--json'])
      return JSON.parse(result.stdout).data.checks.find((c: { id: string }) => c.id === 'smoke.noindex')
    }
    expect(await smoke('/hidden', 'production')).toMatchObject({
      passed: false,
      message: expect.stringContaining('X-Robots-Tag'),
    })
    expect((await smoke('/hidden', 'local')).passed).toBe(true)
    expect((await smoke('/hidden', 'sandbox')).passed).toBe(true)
    expect((await smoke('/public', 'sandbox')).passed).toBe(false)
    expect((await smoke('/public', 'production')).passed).toBe(true)
    const html = '<meta name="robots" content="index"><meta content="none" name="robots">'
    expect(auditHtmlDocument(html, { statusCode: 200, url: '/' }).metrics.noindex).toBe(true)
  } finally {
    server.close()
  }
})

it('runs an explicitly selected project journey, enforcing nonempty and unique step evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-journey-'))
  const url = new URL('http://localhost/')
  const file = 'tests/flow.mjs'
  try {
    mkdirSync(join(dir, 'tests'))
    const execute = async (script: string) => {
      writeFileSync(join(dir, file), script)
      return runBusinessJourney(dir, file, url)
    }
    await expect(
      execute(
        'if(new URL(process.env.AISAAS_JOURNEY_URL).searchParams.get("utm_source")!=="qa") process.exit(1); console.log(JSON.stringify({steps:[{id:"export",passed:false}]}))',
      ),
    ).resolves.toEqual([{ id: 'export', passed: false }])
    await expect(execute('console.log(JSON.stringify({steps:[]}))')).rejects.toThrow()
    await expect(
      execute('console.log(JSON.stringify({steps:Array(2).fill({id:"upgrade",passed:true})}))'),
    ).rejects.toThrow()
    await expect(execute('process.exit(1)')).rejects.toThrow()
    const remote = await runCli([
      'project', 'qa',
      'walkthrough',
      '--url',
      'https://example.com',
      '--journey',
      file,
      '--browser',
      '--json',
    ])
    expect(JSON.parse(remote.stdout).error.code).toBe('INVALID_JOURNEY_TARGET')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
