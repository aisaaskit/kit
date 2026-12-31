import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from './envelope.js'

export type FlagValue = string | boolean | string[]

export interface ParsedArgv {
  positionals: string[]
  flags: Record<string, FlagValue>
}

const NEGATIVE_NUMERIC_LITERAL_RE = /^-\d+(?:\.\d+)?$/
const CLI_FLAG_LIKE_RE = /^--[a-z][a-z0-9_-]*(?:=|$)|^-[a-z]$/i

// Known string-valued content/text flags whose values may start with "-"
// (e.g. YAML frontmatter "---\n...", Markdown bullets "- item", SQL comments "-- ...").
const STRING_VALUE_FLAGS = new Set<string>([
  'markdown',
  'description',
  'summary',
  'body',
  'sql',
  'content',
  'note',
  'reason',
  'message',
  'title',
  'prompt',
  'query',
  'text',
  'html',
])

function shouldConsumeNextAsValue(key: string, next: string | undefined): next is string {
  if (next === undefined) return false
  if (!next.startsWith('-') || NEGATIVE_NUMERIC_LITERAL_RE.test(next)) return true
  if (next.includes('\n') || next.startsWith('---')) return true
  if (STRING_VALUE_FLAGS.has(key) && !CLI_FLAG_LIKE_RE.test(next)) return true
  return false
}

const BOOLEAN_FLAGS = new Set<string>([
  'json',
  'brief',
  'compact',
  'all',
  'all-pages',
  'allow-untracked-release',
  'allow-behind',
  'all-workers',
  'skip-graph-push',
  'skip-smoke',
  'skip-register',
  'available-only',
  'clear',
  'digest',
  'errors',
  'failures',
  'fresh',
  'help',
  'h',
  'install',
  'keep-console-token',
  'local-events',
  'no-build',
  'no-cache',
  'push',
  'remote-secrets',
  'serve',
  'stdin',
  'strict',
  'triage',
  'unlink',
  'update-ui',
  'value-stdin',
  'verify-paddle',
  'with-sandbox',
  'with-user-keys',
  'wrangler',
  'write-lock',
  'dry-run',
  'yes',
  'y',
  'non-interactive',
  'force',
  'no-write',
  'allow-noindex',
  'allow-insecure-http',
  'skip-build',
  'browser',
  'no-browser',
  'apply',
  'expand',
  'offline',
  'simulate',
  'global',
  'matrix',
  'promote-recommended',
  'enforce-cli',
  'no-enforce-cli',
  'no-skills',
  'remote',
  'local-only',
  'local',
  'once',
  'tasks',
  'sync',
  'async',
  'by-pool',
  'seed-demo-item',
  'use',
  'minimal',
  'dispatchable',
  'verify',
  'report',
  'skip-auth-probe',
  'skip-business-journey',
  'skip-mcp-probe',
  'skip-zero-js',
  'auth-session',
  'sample-dynamic',
  'mark-running',
  'no-dispatch',
  'force-dispatch',
  'skip-if-chat',
  'preview',
  'append',
  'publish',
  'sync-global',
  'with-bing',
  'live-probe',
  'no-live-probe',
  'create-gmail-draft',
  'sync-replies',
  'send',
  'no-notify',
  'fix',
  'alphabet',
  'with-volume',
  'track',
  'dispatch',
  'fetch-locale-titles',
  'no-webp',
  'no-og',
  'no-favicons',
  'remove-source',
  'link-gsc',
  'enable-schedule',
  'enabled',
  'notify',
  'force-notify',
  'ingest-sessions',
  'verbose',
  'create-tickets',
  'all-envs',
  'history',
  'tripped-only',
  'human-takeover',
  'notify-feishu',
  'auto-create-work-orders',
  'schedule',
  'capture-before-after',
])
// Note: 'summary' is intentionally NOT in BOOLEAN_FLAGS because it is a string-valued flag
// in `ops ticket create|handoff|close`, `discover wiki`, and `growth` commands (see STRING_VALUE_FLAGS),
// while still working as a bare boolean flag (`--summary --json` or `--summary=true`) in `ops patrol loops`.

// Boolean flags that also accept legacy space-separated explicit `true`/`false` literals
// (e.g. `--notify false`, `--enabled true`) without swallowing arbitrary positional args.
const OPTIONAL_BOOL_VALUE_FLAGS = new Set<string>([
  'enabled',
  'notify',
  'force-notify',
  'notify-feishu',
  'auto-create-work-orders',
])

// Flags that act as boolean switches in some commands (e.g. `qa smoke --sitemap`)
// and accept a URL/path value in others (e.g. `growth indexnow --sitemap https://.../sitemap.xml`).
const OPTIONAL_URL_OR_BOOL_FLAGS = new Set<string>(['sitemap'])

export function parseArgv(argv: readonly string[]): ParsedArgv {
  const positionals: string[] = []
  const flags: Record<string, FlagValue> = {}

  let stopFlags = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (stopFlags) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      stopFlags = true
      continue
    }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eqIdx = body.indexOf('=')
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx)
        const val = body.slice(eqIdx + 1)
        assignFlag(flags, key, val)
      } else {
        const key = body
        if (BOOLEAN_FLAGS.has(key)) {
          const next = argv[i + 1]
          if (
            OPTIONAL_BOOL_VALUE_FLAGS.has(key) &&
            next !== undefined &&
            (next.toLowerCase() === 'true' || next.toLowerCase() === 'false')
          ) {
            assignFlag(flags, key, next)
            i++
          } else if (flags[key] === undefined) {
            flags[key] = true
          } else {
            assignFlag(flags, key, 'true')
          }
        } else if (OPTIONAL_URL_OR_BOOL_FLAGS.has(key)) {
          const next = argv[i + 1]
          if (next !== undefined && (/^https?:\/\//i.test(next) || /\.xml(?:$|\?)/i.test(next))) {
            assignFlag(flags, key, next)
            i++
          } else {
            flags[key] = true
          }
        } else {
          const next = argv[i + 1]
          if (shouldConsumeNextAsValue(key, next)) {
            assignFlag(flags, key, next)
            i++
          } else {
            flags[key] = true
          }
        }
      }
      continue
    }
    if (token.startsWith('-') && token.length === 2) {
      const shortKey = token.slice(1)
      if (shortKey === 'h') {
        flags['help'] = true
      } else if (shortKey === 'v' || shortKey === 'V') {
        flags['version'] = true
      } else if (shortKey === 'y') {
        flags['yes'] = true
      } else if (shortKey === 'g') {
        flags['global'] = true
      } else {
        const next = argv[i + 1]
        if (next !== undefined && (!next.startsWith('-') || NEGATIVE_NUMERIC_LITERAL_RE.test(next))) {
          assignFlag(flags, shortKey, next)
          i++
        } else {
          flags[shortKey] = true
        }
      }
      continue
    }
    positionals.push(token)
  }

  return { positionals, flags }
}

function assignFlag(flags: Record<string, FlagValue>, key: string, value: string): void {
  const existing = flags[key]
  if (existing === undefined) {
    flags[key] = value
  } else if (Array.isArray(existing)) {
    existing.push(value)
  } else if (typeof existing === 'string') {
    flags[key] = [existing, value]
  } else {
    // Preserve a prior bare switch so `--flag --flag=false` is detected as a conflict.
    flags[key] = existing ? ['true', value] : value
  }
}

// Flags that select a single target/mode; repeating them with different values is ambiguous.
const SINGLE_VALUE_FLAGS = new Set<string>([
  'project',
  'app',
  'dir',
  'env',
  'console-env',
  'workspace',
  'format',
  'resume',
  'plan',
])

const FLAG_ALIASES: Record<string, string> = { dry_run: 'dry-run' }

export function normalizeBooleanToken(key: string, value: string | boolean): boolean {
  if (typeof value === 'boolean') return value
  const lowered = value.trim().toLowerCase()
  if (lowered === 'true' || lowered === '1') return true
  if (lowered === 'false' || lowered === '0') return false
  throw new CliExecutionError({
    code: 'INVALID_FLAG_VALUE',
    category: 'args',
    reason: `Invalid boolean value "${value}" for --${key}. Expected --${key}, --${key}=true or --${key}=false.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
  })
}

/**
 * Normalize safety-relevant flags once, before any context preload or dispatch:
 * - aliases (`--dry_run` → `--dry-run`)
 * - repeated boolean switches collapse when they agree, conflict → exit 2
 * - unknown boolean literals (`--dry-run=abc`) → exit 2 instead of silently meaning false
 * - repeated single-value target flags collapse when identical, conflict → exit 2
 */
export function normalizeFlags(flags: Record<string, FlagValue>): Record<string, FlagValue> {
  for (const [alias, canonical] of Object.entries(FLAG_ALIASES)) {
    const aliasVal = flags[alias]
    if (aliasVal === undefined) continue
    delete flags[alias]
    const existing = flags[canonical]
    const toList = (v: FlagValue): string[] =>
      Array.isArray(v) ? v : [typeof v === 'boolean' ? String(v) : v]
    flags[canonical] = existing === undefined ? aliasVal : [...toList(existing), ...toList(aliasVal)]
  }
  for (const [key, val] of Object.entries(flags)) {
    if (BOOLEAN_FLAGS.has(key)) {
      const items = Array.isArray(val) ? val : [val]
      const resolved = items.map((item) => normalizeBooleanToken(key, item))
      if (resolved.some((b) => b !== resolved[0])) {
        throw new CliExecutionError({
          code: 'DUPLICATE_FLAG_CONFLICT',
          category: 'args',
          reason: `Flag --${key} was passed multiple times with conflicting values.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Pass --${key} once.`,
        })
      }
      flags[key] = resolved[0]!
    } else if (SINGLE_VALUE_FLAGS.has(key) && Array.isArray(val)) {
      const distinct = Array.from(new Set(val.map((v) => v.trim())))
      if (distinct.length > 1) {
        throw new CliExecutionError({
          code: 'DUPLICATE_FLAG_CONFLICT',
          category: 'args',
          reason: `Flag --${key} was passed multiple times with different values: ${distinct.map((v) => JSON.stringify(v)).join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Pass --${key} once; the CLI never picks the last value for target flags.`,
        })
      }
      flags[key] = distinct[0]!
    }
  }
  return flags
}

export function getStringFlag(flags: Record<string, FlagValue>, key: string): string | undefined {
  const val = flags[key]
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return val[val.length - 1]
  return undefined
}

export function getBooleanFlag(flags: Record<string, FlagValue>, key: string): boolean {
  const val = flags[key]
  if (typeof val === 'boolean') return val
  if (typeof val === 'string') return val === 'true' || val === '1'
  return false
}

export function getArrayFlag(flags: Record<string, FlagValue>, key: string): string[] {
  const val = flags[key]
  if (Array.isArray(val)) return val
  if (typeof val === 'string') return [val]
  return []
}

export type OutputFormat = 'human' | 'json' | 'jsonl'

export function resolveOutputFormat(
  flags: Record<string, FlagValue>,
  opts?: { commandDeclaresFormatFlag?: boolean },
): OutputFormat {
  const rawFmt = flags['format']
  if (rawFmt !== undefined) {
    const fmt = getStringFlag(flags, 'format')
    if (fmt === 'human' || fmt === 'json' || fmt === 'jsonl') {
      return fmt
    }
    // Commands like `ml model quantize --format gguf --json` declare their own `--format` input.
    if (opts?.commandDeclaresFormatFlag) {
      return getBooleanFlag(flags, 'json') ? 'json' : 'human'
    }
    throw new CliExecutionError({
      code: 'INVALID_FORMAT',
      category: 'args',
      reason: `Invalid --format "${typeof rawFmt === 'boolean' ? '' : String(fmt ?? rawFmt)}". Expected one of: human, json, jsonl.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (getBooleanFlag(flags, 'json')) return 'json'
  return 'human'
}
