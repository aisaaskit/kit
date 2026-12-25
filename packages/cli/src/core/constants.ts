import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI_VERSION = '0.3.33'
export const CLI_API_VERSION = '2.0.0'

export const BUILTIN_SERVICES = [
  'base',
  'console',
  'workspace',
  'discover',
  'wiki',
  'project',
  'db',
  'env',
  'deploy',
  'ai',
  'qa',
  'ops',
  'growth',
  'mail',
  'skill',
  'mcp',
  'plugin',
  'schema',
] as const

export const RESERVED_TOP_LEVEL_TOKENS = new Set<string>([
  'base',
  'login',
  'logout',
  'whoami',
  'doctor',
  'config',
  'update',
  'version',
  'console',
  'workspace',
  'discover',
  'wiki',
  'project',
  'db',
  'env',
  'deploy',
  'ai',
  'qa',
  'ops',
  'growth',
  'mail',
  'skill',
  'mcp',
  'plugin',
  'schema',
])

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * Resolves the monorepo root (or installed package asset root) containing `templates/` and `skills/`.
 */
export function resolveMonorepoRoot(): string {
  let current = resolve(__dirname)
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(current, 'templates')) && existsSync(resolve(current, 'skills'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(__dirname, '..', '..', '..', '..')
}

export function resolveTemplatesDir(): string {
  if (process.env.AISAAS_TEMPLATES_DIR) {
    return resolve(process.env.AISAAS_TEMPLATES_DIR)
  }
  return resolve(resolveMonorepoRoot(), 'templates')
}

export function resolveSkillsDir(): string {
  if (process.env.AISAAS_SKILLS_DIR) {
    return resolve(process.env.AISAAS_SKILLS_DIR)
  }
  return resolve(resolveMonorepoRoot(), 'skills')
}
