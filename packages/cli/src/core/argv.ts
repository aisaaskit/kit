import { EXIT_CODES } from '@aisaaskit/core/contracts'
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
  'compact',
  'all',
  'all-pages',
  'allow-untracked-release',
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
          flags[key] = true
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
    flags[key] = value
  }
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
