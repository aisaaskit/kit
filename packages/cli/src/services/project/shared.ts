import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
} from 'node:path'
import type { AppCapability } from './types.js'

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.md',
  '.astro',
  '.html',
  '.css',
  '.txt',
  '.xml',
  '.sql',
  '.lock',
])

export function toSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'my-saas'
}

export function sanitizeDomain(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^(?:https?:\/\/)+/i, '')
    .replace(/[/?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.+$/, '')
    .toLowerCase()
  return cleaned
}

/**
 * Strip any embedded credentials (username/password/token) from a Git remote URL.
 * Supports https://, http://, ssh://, git://, and SCP-style user@host:path syntax.
 * Returns undefined for empty or local filesystem paths.
 */
export function sanitizeGitRemoteUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined

  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.username = ''
        parsed.password = ''
        parsed.search = ''
        parsed.hash = ''
      } else {
        // Keep ssh/git username (e.g. git@) but strip any embedded password
        parsed.password = ''
      }
      return parsed.toString().replace(/\/+$/, '')
    } catch {
      return undefined
    }
  }

  // SCP-style git remote (e.g. git@github.com:org/repo.git or user:secret@host:org/repo.git)
  const scpMatch = /^([^@/\s]+?)@([a-zA-Z0-9._-]+):(.+)$/.exec(trimmed)
  if (scpMatch) {
    const rawUser = scpMatch[1]!
    const host = scpMatch[2]!
    const repoPath = scpMatch[3]!
    const userOnly = rawUser.includes(':') ? rawUser.slice(0, rawUser.indexOf(':')) : rawUser
    return `${userOnly || 'git'}@${host}:${repoPath}`
  }

  return undefined
}

export function inferSanitizedGitOriginUrl(dir: string): string | undefined {
  try {
    const res = spawnSync('git', ['remote', 'get-url', 'origin'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 3000,
    })
    if (res.status !== 0 || !res.stdout) return undefined
    return sanitizeGitRemoteUrl(res.stdout)
  } catch {
    return undefined
  }
}

export function deriveSandboxDomain(rawDomain: string): string {
  const domain = sanitizeDomain(rawDomain)
  if (!domain) return 'sandbox.example.com'
  if (domain.endsWith('.workers.dev')) {
    const dotIdx = domain.indexOf('.')
    const workerLabel = dotIdx > 0 ? domain.slice(0, dotIdx) : domain
    const rest = dotIdx > 0 ? domain.slice(dotIdx + 1) : ''
    if (domain.includes('-sandbox.') || workerLabel.endsWith('-sandbox')) {
      return domain
    }
    return rest ? `${workerLabel}-sandbox.${rest}` : domain
  }
  if (domain.startsWith('sandbox.')) return domain
  return `sandbox.${domain}`
}

export function scaffoldMlWorkspace(
  projectDir: string,
  dryRun: boolean,
): string[] {
  const created: string[] = []
  const gitkeepRel = 'ml/datasets/.gitkeep'
  const gitkeepAbs = resolve(projectDir, gitkeepRel)
  if (!existsSync(gitkeepAbs)) {
    if (!dryRun) {
      mkdirSync(dirname(gitkeepAbs), { recursive: true })
      writeFileSync(gitkeepAbs, '', 'utf8')
    }
    created.push(gitkeepRel)
  }

  const rulesRel = 'spec/domain-rules.yaml'
  const rulesAbs = resolve(projectDir, rulesRel)
  if (!existsSync(rulesAbs)) {
    const domainSlug = basename(projectDir) || 'default'
    const starterRules = `schema_version: 1
domain: ${domainSlug}
rules:
  - id: starter_allow
    description: Starter deterministic rule placeholder for TS/Python parity checks.
    action: allow
    when:
      min_confidence: 0.5
`
    if (!dryRun) {
      mkdirSync(dirname(rulesAbs), { recursive: true })
      writeFileSync(rulesAbs, starterRules, 'utf8')
    }
    created.push(rulesRel)
  }
  return created
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function formatYamlScalar(value: string): string {
  if (/[:#[\]{}&*!|>'"%@`\n\r]/.test(value) || /^\s|\s$/.test(value)) {
    return JSON.stringify(value)
  }
  return value
}

function renderTemplateFileContent(
  raw: string,
  ext: string,
  replacements: Record<string, string>,
): string {
  let content = raw
  const isJsLike = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
  const isHtml = ext === '.html'
  const isYaml = ext === '.yaml' || ext === '.yml'

  for (const [token, val] of Object.entries(replacements)) {
    if (token === '{{APP_NAME}}' && isJsLike) {
      const singleQuotedSafe = JSON.stringify(val).slice(1, -1).replace(/'/g, "\\'")
      content = content
        .split(`'${token}'`)
        .join(JSON.stringify(val))
        .split(`"${token}"`)
        .join(JSON.stringify(val))
        .split(token)
        .join(singleQuotedSafe)
    } else if (token === '{{APP_NAME}}' && isHtml) {
      content = content.split(token).join(escapeHtmlText(val))
    } else if (token === '{{APP_NAME}}' && isYaml) {
      content = content.split(token).join(formatYamlScalar(val))
    } else {
      content = content.split(token).join(val)
    }
  }
  return content
}

export function copyTemplateDir(
  srcDir: string,
  destDir: string,
  replacements: Record<string, string>,
  createdFiles: string[],
  rootDest: string,
): void {
  mkdirSync(destDir, { recursive: true })
  const entries = readdirSync(srcDir).sort()
  const hasGitignoreTemplate = entries.includes('gitignore.template')
  for (const entry of entries) {
    if (['node_modules', 'dist', '.astro', '.wrangler', '.git'].includes(entry)) continue
    if (entry === '.gitignore' && hasGitignoreTemplate) continue
    if (basename(srcDir) === '.aisaas' && ['state', 'walkthrough', 'evidence'].includes(entry)) continue
    if (entry.startsWith('.dev.vars') || entry === '.env' || entry.startsWith('.env.')) continue
    const srcPath = join(srcDir, entry)
    const destPath = join(destDir, entry === 'gitignore.template' ? '.gitignore' : entry)
    let st
    try {
      st = statSync(srcPath)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      copyTemplateDir(srcPath, destPath, replacements, createdFiles, rootDest)
    } else {
      const ext = extname(entry)
      const isText = TEXT_EXTENSIONS.has(ext) || entry === 'aisaas.lock'
      if (isText) {
        const content = renderTemplateFileContent(readFileSync(srcPath, 'utf8'), ext, replacements)
        writeFileSync(destPath, content, 'utf8')
      } else {
        writeFileSync(destPath, readFileSync(srcPath))
      }
      createdFiles.push(relative(rootDest, destPath))
    }
  }
}

export function walkRepoFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    if (
      entry === 'node_modules' ||
      entry === 'dist' ||
      entry === '.git' ||
      entry === '.astro' ||
      entry === '.wrangler' ||
      entry === '.claude'
    ) {
      continue
    }
    const full = join(dir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      walkRepoFiles(full, out)
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

export function updateConfigCapabilities(
  content: string,
  capability: AppCapability,
): { next: string; capabilities: string[]; alreadyPresent: boolean } {
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = content.match(capArrayRe)
  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      return { next: content, capabilities: existing, alreadyPresent: true }
    }
    const updated = [...existing, capability]
    const formatted = `capabilities: [${updated.map((c) => `'${c}'`).join(', ')}]`
    return {
      next: content.replace(capArrayRe, formatted),
      capabilities: updated,
      alreadyPresent: false,
    }
  }

  const line = `  capabilities: ['${capability}'],\n`
  if (/^\s*plugins\s*:/m.test(content)) {
    return {
      next: content.replace(/^(\s*plugins\s*:)/m, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  if (/\}\s*as\s+const/.test(content)) {
    return {
      next: content.replace(/(\}\s*as\s+const)/, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  const lastBrace = content.lastIndexOf('}')
  if (lastBrace !== -1) {
    return {
      next: content.slice(0, lastBrace) + line + content.slice(lastBrace),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  return {
    next: content + `\nexport const capabilities = ['${capability}'] as const\n`,
    capabilities: [capability],
    alreadyPresent: false,
  }
}

export function readJsonlRecords<T = Record<string, unknown>>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const items: T[] = []
  for (const line of lines) {
    try {
      items.push(JSON.parse(line) as T)
    } catch {
      // skip corrupt trailing line
    }
  }
  return items
}

export function resolveDashboardAuthToken(): string | undefined {
  return (
    process.env.AISAAS_CONSOLE_TOKEN ||
    process.env.AISAAS_DASHBOARD_TOKEN ||
    process.env.AISAAS_CONTROL_TOKEN ||
    process.env.AISAAS_API_TOKEN ||
    process.env.DASHBOARD_API_TOKEN ||
    process.env.AISAAS_TOKEN
  )
}
