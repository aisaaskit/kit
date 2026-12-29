import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  isPlaceholderKvId,
  parseWranglerKvCreateId,
  parseWranglerKvListOutput,
  parseWranglerQueuesListOutput,
  patchWranglerKvNamespaceId,
} from '../services/project/env/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeWranglerJsoncFixture(): string {
  return `{
  // Local development bindings
  "name": "acme-saas",
  "main": "server/index.ts",
  "d1_databases": [
    { "binding": "DB", "database_name": "acme-saas-local-db", "database_id": "local-acme-d1" }
  ],
  "kv_namespaces": [
    { "binding": "CACHE", "id": "local-cache-kv" }
  ],
  "queues": {
    "producers": [
      { "binding": "JOBS_QUEUE", "queue": "acme-saas-local-jobs" }
    ],
    "consumers": [
      { "queue": "acme-saas-local-jobs", "max_batch_size": 5 }
    ]
  },
  "triggers": {
    "crons": ["*/5 * * * *"]
  },
  "vars": {
    "APP_ENV": "local"
  },
  "env": {
    "sandbox": {
      "name": "acme-saas-sandbox",
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "acme-saas-sandbox-db",
          "database_id": "11111111-2222-4333-8444-555555555555"
        }
      ],
      "kv_namespaces": [
        {
          "binding": "CACHE",
          "id": "placeholder-sandbox-cache",
          "preview_id": "preview-sandbox-cache"
        },
        {
          "binding": "SESSIONS",
          "id": "REPLACE_ME_SESSIONS_KV"
        },
        {
          "binding": "FLAGS",
          "id": "a1b2c3d4e5f60718293a4b5c6d7e8f90"
        }
      ],
      "queues": {
        "producers": [
          { "binding": "JOBS_QUEUE", "queue": "acme-saas-sandbox-jobs" },
          { "binding": "EMAIL_QUEUE", "queue": "acme-saas-sandbox-emails" }
        ],
        "consumers": [
          {
            "queue": "acme-saas-sandbox-jobs",
            "max_batch_size": 10,
            "max_batch_timeout": 30,
            "max_retries": 3,
            "dead_letter_queue": "acme-saas-sandbox-jobs-dlq"
          },
          {
            "queue": "acme-saas-sandbox-webhook-events",
            "max_batch_size": 20
          }
        ]
      },
      "triggers": {
        "crons": ["*/15 * * * *", "0 2 * * *"]
      },
      "vars": {
        "APP_ENV": "sandbox",
        "ROBOTS_NOINDEX": "true"
      }
    },
    "production": {
      "name": "acme-saas-production",
      "kv_namespaces": [
        { "binding": "CACHE", "id": "placeholder-prod-cache" }
      ],
      "queues": {
        "producers": [
          { "binding": "JOBS_QUEUE", "queue": "acme-saas-prod-jobs" }
        ]
      },
      "triggers": {
        "crons": ["0 * * * *", "0 0 * * 0"]
      },
      "vars": {
        "APP_ENV": "production"
      }
    }
  }
}
`
}

describe('v0.2.12 TK-d3ab30cc3c32: env.provision KV & Queues + env.list Cron/Queue visibility', () => {
  it('detects placeholder KV IDs and parses Wrangler KV/Queues output formats cleanly', () => {
    // Placeholder KV ID detection
    expect(isPlaceholderKvId(undefined)).toBe(true)
    expect(isPlaceholderKvId('')).toBe(true)
    expect(isPlaceholderKvId('placeholder-kv')).toBe(true)
    expect(isPlaceholderKvId('REPLACE_ME_KV')).toBe(true)
    expect(isPlaceholderKvId('REPLACE_WITH_KV_ID')).toBe(true)
    expect(isPlaceholderKvId('TODO_KV_ID')).toBe(true)
    expect(isPlaceholderKvId('00000000000000000000000000000000')).toBe(true)
    expect(isPlaceholderKvId('00000000abcdef1234567890abcdef12')).toBe(true)
    expect(isPlaceholderKvId('sandbox-cache-kv')).toBe(true)
    expect(isPlaceholderKvId('11111111-2222-4333-8444-555555555555')).toBe(true)
    expect(isPlaceholderKvId('a1b2c3d4e5f60718293a4b5c6d7e8f90')).toBe(false)

    // KV list & create parsers
    const kvMap = parseWranglerKvListOutput(`
Notice: minor warning
[
  {"id": "11112222333344445555666677778888", "title": "acme-saas-sandbox-cache"},
  {"id": "00000000000000000000000000000000", "title": "ignored-zero"}
]
`)
    expect(kvMap.get('acme-saas-sandbox-cache')).toBe('11112222333344445555666677778888')
    expect(kvMap.has('ignored-zero')).toBe(false)

    expect(
      parseWranglerKvCreateId(`
🌀 Creating namespace with title "acme-saas-sandbox-CACHE"
✨ Success!
{
  "binding": "CACHE",
  "id": "abcdef0123456789abcdef0123456789"
}
`),
    ).toBe('abcdef0123456789abcdef0123456789')

    expect(
      parseWranglerKvCreateId(`
[[kv_namespaces]]
binding = "CACHE"
id = "fedcba9876543210fedcba9876543210"
`),
    ).toBe('fedcba9876543210fedcba9876543210')

    // Queues list parser: JSON array, JSON object, Unicode box table, ASCII pipe table, key-value
    expect(
      Array.from(
        parseWranglerQueuesListOutput('[{"queue_name":"q-alpha"},{"name":"q-beta"}]'),
      ).sort(),
    ).toEqual(['q-alpha', 'q-beta'])

    expect(
      Array.from(
        parseWranglerQueuesListOutput('{"queues":[{"queue_name":"q-wrapped"}]}'),
      ),
    ).toEqual(['q-wrapped'])

    expect(
      Array.from(
        parseWranglerQueuesListOutput(`
⛅️ wrangler 4.12.0 [info]
┌──────────────────────────────────┬────────────────────────────┬──────────────────────────┐
│ id                               │ name                       │ created_on               │
├──────────────────────────────────┼────────────────────────────┼──────────────────────────┤
│ 1234567890abcdef1234567890abcdef │ acme-saas-sandbox-jobs     │ 2026-01-01T00:00:00.000Z │
│ fedcba0987654321fedcba0987654321 │ acme-saas-sandbox-emails   │ 2026-01-01T00:00:00.000Z │
└──────────────────────────────────┴────────────────────────────┴──────────────────────────┘
`),
      ).sort(),
    ).toEqual(['acme-saas-sandbox-emails', 'acme-saas-sandbox-jobs'])

    expect(
      Array.from(
        parseWranglerQueuesListOutput(`
| name | id |
| ascii-queue-1 | 12345678 |
`),
      ),
    ).toEqual(['ascii-queue-1'])

    // KV TOML patch preserves preview_id and unrelated sections
    const rawToml = `name = "demo"

[[env.sandbox.kv_namespaces]]
binding = "CACHE"
id = "TODO_CACHE"
preview_id = "keep-preview-id"

[[env.production.kv_namespaces]]
binding = "CACHE"
id = "placeholder-prod"
`
    const patchedToml = patchWranglerKvNamespaceId(rawToml, '/tmp/wrangler.toml', {
      env: 'sandbox',
      binding: 'CACHE',
      hasExplicitEnvBlock: true,
      newId: 'abcdef0123456789abcdef0123456789',
    })
    expect(patchedToml.patched).toBe(true)
    expect(patchedToml.content).toContain('id = "abcdef0123456789abcdef0123456789"')
    expect(patchedToml.content).toContain('preview_id = "keep-preview-id"')
    expect(patchedToml.content).toContain('id = "placeholder-prod"')
  })

  it('env provision --env sandbox --dry-run detects placeholder KV namespace IDs + declared Queues without mutating config', async () => {
    const dir = makeTempDir('aisaas-v0212-dry-')
    const wranglerPath = join(dir, 'wrangler.jsonc')
    const initialContent = makeWranglerJsoncFixture()
    writeFileSync(wranglerPath, initialContent, 'utf8')

    const dryRes = await runCli(['project', 'env', 'provision',
      '--env',
      'sandbox',
      '--dry-run',
      '--dir',
      dir,
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)

    const dryData = JSON.parse(dryRes.stdout).data as {
      env: string
      dry_run: boolean
      patched_config: boolean
      d1_to_create: unknown[]
      kv_to_create: Array<{ binding: string; title: string; current_id: string | null }>
      kv_already_configured: Array<{ binding: string; title: string; id: string }>
      queues_to_create: Array<{
        queue: string
        binding: string | null
        bindings: string[]
        roles: string[]
      }>
      planned_actions: string[]
    }

    expect(dryData.env).toBe('sandbox')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.patched_config).toBe(false)
    expect(dryData.d1_to_create).toEqual([])
    expect(dryData.kv_to_create).toEqual([
      {
        binding: 'CACHE',
        title: 'acme-saas-sandbox-cache',
        current_id: 'placeholder-sandbox-cache',
      },
      {
        binding: 'SESSIONS',
        title: 'acme-saas-sandbox-sessions',
        current_id: 'REPLACE_ME_SESSIONS_KV',
      },
    ])
    expect(dryData.kv_already_configured).toEqual([
      {
        binding: 'FLAGS',
        title: 'acme-saas-sandbox-flags',
        id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      },
    ])
    expect(dryData.queues_to_create).toEqual([
      {
        queue: 'acme-saas-sandbox-jobs',
        binding: 'JOBS_QUEUE',
        bindings: ['JOBS_QUEUE'],
        roles: ['producer', 'consumer'],
      },
      {
        queue: 'acme-saas-sandbox-emails',
        binding: 'EMAIL_QUEUE',
        bindings: ['EMAIL_QUEUE'],
        roles: ['producer'],
      },
      {
        queue: 'acme-saas-sandbox-webhook-events',
        binding: null,
        bindings: [],
        roles: ['consumer'],
      },
    ])
    expect(dryData.planned_actions.some((a) => a.includes('acme-saas-sandbox-cache'))).toBe(true)
    expect(dryData.planned_actions.some((a) => a.includes('acme-saas-sandbox-jobs'))).toBe(true)

    // wrangler.jsonc must remain untouched in dry-run
    expect(readFileSync(wranglerPath, 'utf8')).toBe(initialContent)
  })

  it('env provision --env sandbox creates missing KV & Queue, patches wrangler.jsonc cleanly, and handles existing KV/Queues idempotently', async () => {
    const dir = makeTempDir('aisaas-v0212-real-')
    const wranglerPath = join(dir, 'wrangler.jsonc')
    writeFileSync(wranglerPath, makeWranglerJsoncFixture(), 'utf8')

    const binDir = makeTempDir('aisaas-v0212-wrangler-')
    const callsLog = join(binDir, 'calls.log')
    const mockWrangler = join(binDir, 'wrangler-kv-queues.sh')
    const createdCacheKvId = '11223344556677889900aabbccddeeff'
    const existingSessionsKvId = 'ffeeddccbbaa00998877665544332211'

    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${callsLog}"
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]" >&2
  exit 1
fi
if [ "$1" = "kv" ] && [ "$2" = "namespace" ] && [ "$3" = "list" ]; then
  echo '[{"id":"${existingSessionsKvId}","title":"acme-saas-sandbox-SESSIONS"}]'
  exit 0
fi
if [ "$1" = "kv" ] && [ "$2" = "namespace" ] && [ "$3" = "create" ]; then
  echo "🌀 Creating namespace with title \\"acme-saas-sandbox-$4\\""
  echo "{\\"binding\\":\\"$4\\",\\"id\\":\\"${createdCacheKvId}\\"}"
  exit 0
fi
if [ "$1" = "queues" ] && [ "$2" = "list" ]; then
  cat <<'TABLE'
┌──────────────────────────────────┬────────────────────────────┬──────────────────────────┐
│ id                               │ name                       │ created_on               │
├──────────────────────────────────┼────────────────────────────┼──────────────────────────┤
│ 99887766554433221100aabbccddeeff │ acme-saas-sandbox-emails   │ 2026-01-01T00:00:00.000Z │
└──────────────────────────────────┴────────────────────────────┴──────────────────────────┘
TABLE
  exit 0
fi
if [ "$1" = "queues" ] && [ "$2" = "create" ]; then
  if [ "$3" = "acme-saas-sandbox-webhook-events" ]; then
    echo "Error: Queue acme-saas-sandbox-webhook-events already exists" >&2
    exit 1
  fi
  echo "Created queue $3"
  exit 0
fi
echo "Unexpected wrangler args: $*" >&2
exit 9
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler
      process.env.CLOUDFLARE_API_TOKEN = 'stale-token-triggers-fallback'

      const res = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dir', dir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const envelope = JSON.parse(res.stdout) as {
        notices: string[]
        data: {
          env: string
          dry_run: boolean
          patched_config: boolean
          retried_without_api_token: boolean
          kv_provisioned: Array<{ binding: string; title: string; id: string }>
          kv_existing: Array<{ binding: string; title: string; id: string }>
          queues_provisioned: Array<{
            queue: string
            binding: string | null
            bindings: string[]
            roles: string[]
          }>
          queues_existing: Array<{
            queue: string
            binding: string | null
            bindings: string[]
            roles: string[]
          }>
        }
      }

      expect(envelope.data.env).toBe('sandbox')
      expect(envelope.data.dry_run).toBe(false)
      expect(envelope.data.patched_config).toBe(true)
      expect(envelope.data.retried_without_api_token).toBe(true)
      expect(envelope.notices.some((n) => n.includes('CLOUDFLARE_API_TOKEN'))).toBe(true)

      // CACHE created, SESSIONS reused from remote list, FLAGS already configured
      expect(envelope.data.kv_provisioned).toEqual([
        {
          binding: 'CACHE',
          title: 'acme-saas-sandbox-cache',
          id: createdCacheKvId,
        },
      ])
      expect(envelope.data.kv_existing).toEqual([
        {
          binding: 'FLAGS',
          title: 'acme-saas-sandbox-flags',
          id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        },
        {
          binding: 'SESSIONS',
          title: 'acme-saas-sandbox-sessions',
          id: existingSessionsKvId,
        },
      ])

      // jobs created, emails already in list, webhook-events treated idempotently via "already exists"
      expect(envelope.data.queues_provisioned).toEqual([
        {
          queue: 'acme-saas-sandbox-jobs',
          binding: 'JOBS_QUEUE',
          bindings: ['JOBS_QUEUE'],
          roles: ['producer', 'consumer'],
        },
      ])
      expect(envelope.data.queues_existing).toEqual([
        {
          queue: 'acme-saas-sandbox-emails',
          binding: 'EMAIL_QUEUE',
          bindings: ['EMAIL_QUEUE'],
          roles: ['producer'],
        },
        {
          queue: 'acme-saas-sandbox-webhook-events',
          binding: null,
          bindings: [],
          roles: ['consumer'],
        },
      ])

      // Verify wrangler.jsonc patched sandbox KV IDs ONLY, preserving comments, preview_id, local & production
      const afterContent = readFileSync(wranglerPath, 'utf8')
      expect(afterContent).toContain(`"id": "${createdCacheKvId}"`)
      expect(afterContent).toContain(`"id": "${existingSessionsKvId}"`)
      expect(afterContent).toContain('"preview_id": "preview-sandbox-cache"')
      expect(afterContent).toContain('"id": "a1b2c3d4e5f60718293a4b5c6d7e8f90"')
      expect(afterContent).toContain('"id": "local-cache-kv"')
      expect(afterContent).toContain('"id": "placeholder-prod-cache"')
      expect(afterContent).toContain('// Local development bindings')

      // Verify exact wrangler CLI invocations (CACHE created with --env sandbox; SESSIONS NOT re-created)
      const calls = readFileSync(callsLog, 'utf8').trim().split('\n')
      expect(calls).toContain('kv namespace list')
      expect(
        calls.some(
          (c) =>
            c.startsWith('kv namespace create CACHE ') &&
            c.includes('--env sandbox') &&
            c.includes('--config'),
        ),
      ).toBe(true)
      expect(calls.some((c) => c.includes('kv namespace create SESSIONS'))).toBe(false)
      expect(calls).toContain('queues list')
      expect(calls).toContain('queues create acme-saas-sandbox-jobs')
      expect(calls.some((c) => c.includes('queues create acme-saas-sandbox-emails'))).toBe(false)

      // Subsequent dry-run sees zero KV namespaces left to create
      const dryAfter = await runCli(['project', 'env', 'provision',
        '--env',
        'sandbox',
        '--dry-run',
        '--dir',
        dir,
        '--json',
      ])
      expect(dryAfter.exitCode).toBe(EXIT_CODES.OK)
      const dryAfterData = JSON.parse(dryAfter.stdout).data as {
        kv_to_create: unknown[]
        kv_already_configured: Array<{ binding: string; id: string }>
      }
      expect(dryAfterData.kv_to_create).toEqual([])
      expect(dryAfterData.kv_already_configured.map((k) => [k.binding, k.id])).toEqual([
        ['CACHE', createdCacheKvId],
        ['SESSIONS', existingSessionsKvId],
        ['FLAGS', 'a1b2c3d4e5f60718293a4b5c6d7e8f90'],
      ])
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  })

  it('env list surfaces per-environment crons (triggers.crons) and queues (producers/consumers) for both wrangler.jsonc and wrangler.toml', async () => {
    // 1. wrangler.jsonc
    const jsoncDir = makeTempDir('aisaas-v0212-list-jsonc-')
    writeFileSync(join(jsoncDir, 'wrangler.jsonc'), makeWranglerJsoncFixture(), 'utf8')

    const jsoncListRes = await runCli(['project', 'env', 'list', '--dir', jsoncDir, '--json'])
    expect(jsoncListRes.exitCode).toBe(EXIT_CODES.OK)
    const jsoncEnvs = JSON.parse(jsoncListRes.stdout).data.environments as Array<{
      env: string
      worker_name: string
      d1_ids: string[]
      kv_ids: string[]
      queues: string[]
      queue_bindings: {
        producers: Array<{ binding: string; queue: string }>
        consumers: Array<{
          queue: string
          max_batch_size?: number
          max_batch_timeout?: number
          max_retries?: number
          dead_letter_queue?: string
        }>
      }
      crons: string[]
      vars_keys: string[]
    }>

    const localEnv = jsoncEnvs.find((e) => e.env === 'local')
    const sandboxEnv = jsoncEnvs.find((e) => e.env === 'sandbox')
    const prodEnv = jsoncEnvs.find((e) => e.env === 'production')

    expect(localEnv?.crons).toEqual(['*/5 * * * *'])
    expect(localEnv?.queues).toEqual(['acme-saas-local-jobs'])
    expect(localEnv?.queue_bindings).toEqual({
      producers: [{ binding: 'JOBS_QUEUE', queue: 'acme-saas-local-jobs' }],
      consumers: [{ queue: 'acme-saas-local-jobs', max_batch_size: 5 }],
    })

    expect(sandboxEnv?.crons).toEqual(['*/15 * * * *', '0 2 * * *'])
    expect(sandboxEnv?.queues).toEqual([
      'acme-saas-sandbox-jobs',
      'acme-saas-sandbox-emails',
      'acme-saas-sandbox-webhook-events',
    ])
    expect(sandboxEnv?.queue_bindings).toEqual({
      producers: [
        { binding: 'JOBS_QUEUE', queue: 'acme-saas-sandbox-jobs' },
        { binding: 'EMAIL_QUEUE', queue: 'acme-saas-sandbox-emails' },
      ],
      consumers: [
        {
          queue: 'acme-saas-sandbox-jobs',
          max_batch_size: 10,
          max_batch_timeout: 30,
          max_retries: 3,
          dead_letter_queue: 'acme-saas-sandbox-jobs-dlq',
        },
        {
          queue: 'acme-saas-sandbox-webhook-events',
          max_batch_size: 20,
        },
      ],
    })

    expect(prodEnv?.crons).toEqual(['0 * * * *', '0 0 * * 0'])
    expect(prodEnv?.queues).toEqual(['acme-saas-prod-jobs'])
    expect(prodEnv?.queue_bindings).toEqual({
      producers: [{ binding: 'JOBS_QUEUE', queue: 'acme-saas-prod-jobs' }],
      consumers: [],
    })

    // 2. wrangler.toml (single-line & multi-line crons + queues producers/consumers + KV)
    const tomlDir = makeTempDir('aisaas-v0212-list-toml-')
    writeFileSync(
      join(tomlDir, 'wrangler.toml'),
      `name = "toml-worker"

[triggers]
crons = ["*/10 * * * *"]

[[queues.producers]]
binding = "EVENTS"
queue = "toml-local-events"

[env.sandbox]
name = "toml-worker-sandbox"

[env.sandbox.triggers]
crons = [
  "*/30 * * * *",
  "0 4 * * *"
]

[[env.sandbox.kv_namespaces]]
binding = "SESSIONS"
id = "TODO_SESSIONS"

[[env.sandbox.queues.producers]]
binding = "EVENTS"
queue = "toml-sandbox-events"

[[env.sandbox.queues.consumers]]
queue = "toml-sandbox-events"
max_batch_size = 15
`,
      'utf8',
    )

    const tomlListRes = await runCli(['project', 'env', 'list', '--dir', tomlDir, '--json'])
    expect(tomlListRes.exitCode).toBe(EXIT_CODES.OK)
    const tomlEnvs = JSON.parse(tomlListRes.stdout).data.environments as typeof jsoncEnvs
    const tomlLocal = tomlEnvs.find((e) => e.env === 'local')
    const tomlSandbox = tomlEnvs.find((e) => e.env === 'sandbox')

    expect(tomlLocal?.crons).toEqual(['*/10 * * * *'])
    expect(tomlLocal?.queues).toEqual(['toml-local-events'])
    expect(tomlLocal?.queue_bindings.producers).toEqual([
      { binding: 'EVENTS', queue: 'toml-local-events' },
    ])

    expect(tomlSandbox?.crons).toEqual(['*/30 * * * *', '0 4 * * *'])
    expect(tomlSandbox?.queues).toEqual(['toml-sandbox-events'])
    expect(tomlSandbox?.queue_bindings).toEqual({
      producers: [{ binding: 'EVENTS', queue: 'toml-sandbox-events' }],
      consumers: [{ queue: 'toml-sandbox-events', max_batch_size: 15 }],
    })

    // Dry-run env provision also works cleanly against wrangler.toml
    const tomlDryRes = await runCli(['project', 'env', 'provision',
      '--env',
      'sandbox',
      '--dry-run',
      '--dir',
      tomlDir,
      '--json',
    ])
    expect(tomlDryRes.exitCode).toBe(EXIT_CODES.OK)
    const tomlDryData = JSON.parse(tomlDryRes.stdout).data as {
      kv_to_create: Array<{ binding: string; title: string; current_id: string | null }>
      queues_to_create: Array<{ queue: string; bindings: string[]; roles: string[] }>
    }
    expect(tomlDryData.kv_to_create).toEqual([
      {
        binding: 'SESSIONS',
        title: 'toml-worker-sandbox-sessions',
        current_id: 'TODO_SESSIONS',
      },
    ])
    expect(tomlDryData.queues_to_create).toEqual([
      {
        queue: 'toml-sandbox-events',
        binding: 'EVENTS',
        bindings: ['EVENTS'],
        roles: ['producer', 'consumer'],
      },
    ])
  })

  it('TK-70308b8c14cf: env.diff falls back to .dev.vars.example when .env.example is absent and prefers .env.example when both exist', async () => {
    const dir = makeTempDir('aisaas-v0213-env-diff-devvars-')
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify(
        {
          name: 'ecommercereturn',
          vars: {
            ENVIRONMENT: 'local',
          },
          env: {
            sandbox: {
              name: 'ecommercereturn-sandbox',
              vars: {
                ENVIRONMENT: 'sandbox',
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    // 1. Only .dev.vars.example exists (no .env.example) -> env.diff uses .dev.vars.example
    writeFileSync(
      join(dir, '.dev.vars.example'),
      [
        '# Local Cloudflare Worker secrets',
        'ENVIRONMENT=local',
        'PADDLE_API_KEY=pdl_sdbx_apikey_example',
        'GOOGLE_CLIENT_ID=',
        '',
      ].join('\n'),
      'utf8',
    )

    const fallbackRes = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
    expect(fallbackRes.exitCode).toBe(EXIT_CODES.OK)
    const fallbackData = JSON.parse(fallbackRes.stdout).data as {
      in_sync: boolean
      required_count: number
      required_keys: string[]
      present_keys: string[]
      missing_keys: string[]
      extra_keys: string[]
      sources: { example_file: string | null }
    }
    expect(fallbackData.sources.example_file).toBe('.dev.vars.example')
    expect(fallbackData.in_sync).toBe(false)
    expect(fallbackData.required_count).toBe(3)
    expect(fallbackData.required_keys).toEqual([
      'ENVIRONMENT',
      'GOOGLE_CLIENT_ID',
      'PADDLE_API_KEY',
    ])
    expect(fallbackData.present_keys).toEqual(['ENVIRONMENT'])
    expect(fallbackData.missing_keys).toEqual(['GOOGLE_CLIENT_ID', 'PADDLE_API_KEY'])

    // 2. For --env local, keys set in .dev.vars satisfy .dev.vars.example
    writeFileSync(
      join(dir, '.dev.vars'),
      'PADDLE_API_KEY=pdl_sdbx_local\nGOOGLE_CLIENT_ID=gid-local\n',
      'utf8',
    )
    const localInSyncRes = await runCli(['project', 'env', 'diff', '--env', 'local', '--dir', dir, '--json'])
    expect(localInSyncRes.exitCode).toBe(EXIT_CODES.OK)
    const localInSyncData = JSON.parse(localInSyncRes.stdout).data as typeof fallbackData
    expect(localInSyncData.sources.example_file).toBe('.dev.vars.example')
    expect(localInSyncData.in_sync).toBe(true)
    expect(localInSyncData.missing_keys).toEqual([])
    expect(localInSyncData.present_keys).toEqual([
      'ENVIRONMENT',
      'GOOGLE_CLIENT_ID',
      'PADDLE_API_KEY',
    ])

    // 3. When .env.example is ALSO present, .env.example takes precedence over .dev.vars.example
    writeFileSync(join(dir, '.env.example'), 'ENVIRONMENT=\nCUSTOM_ONLY_KEY=\n', 'utf8')
    const preferDotEnvRes = await runCli(['project', 'env', 'diff',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--json',
    ])
    expect(preferDotEnvRes.exitCode).toBe(EXIT_CODES.OK)
    const preferDotEnvData = JSON.parse(preferDotEnvRes.stdout).data as typeof fallbackData
    expect(preferDotEnvData.sources.example_file).toBe('.env.example')
    expect(preferDotEnvData.required_keys).toEqual(['CUSTOM_ONLY_KEY', 'ENVIRONMENT'])
    expect(preferDotEnvData.missing_keys).toEqual(['CUSTOM_ONLY_KEY'])
  })
})
