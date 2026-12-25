import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { describe, expect, it } from 'vitest'
import { createCliRuntime, runCli } from '../index.js'
import {
  extractCliInvocationsFromMarkdown,
  loadAvailableSkills,
} from '../services/skill.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const SKILLS_DIR = resolve(REPO_ROOT, 'skills')
const PLUGIN_DIRS = [
  resolve(REPO_ROOT, 'plugins', 'ml'),
  resolve(REPO_ROOT, 'plugins', 'game'),
]

const SKILL_DOC_GLOBAL_FLAGS = new Set([
  'json',
  'format',
  'compact',
  'all',
  'dir',
  'env',
  'console-env',
  'dry-run',
  'yes',
  'non-interactive',
  'help',
  'url',
  'token',
  'app',
  'project',
  'context',
  'workspace',
  'report',
  'allow-insecure-http',
  'plugins-dir',
])

const FORBIDDEN_SKILL_LEAK_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'hardcoded root repos path', pattern: new RegExp('/' + 'root/repos\\b', 'i') },
  { label: 'hardcoded root dot-gemini path', pattern: new RegExp('/' + 'root/\\.gemini\\b', 'i') },
  { label: 'private site-growth-patrol script/repo', pattern: /\bsite-growth-patrol\b/i },
  { label: 'private patrol Python scripts', pattern: /\b(?:fetch-competitor|budget-guard|walkthrough-smoke|collect-context|commit-snapshot)\.py\b/i },
  { label: 'deprecated internal domain/worker', pattern: /\baisaaskit(?:\.cn|-cn\.workers\.dev)\b/i },
  { label: 'deprecated internal console URL', pattern: /\baisaas\.aisaaskit\.cn\b/i },
  { label: 'ghost binary aisaaskit-gmail', pattern: /\baisaaskit-gmail\b/i },
  {
    label: 'non-existent ghost skill names',
    pattern:
      /\b(?:aisaaskit-app-repair|billing-entitlement-repair|oauth-diagnose|webhook-idempotency|mobile-layout-review|job-reliability|game-walkthrough)\b/,
  },
  {
    label: 'deprecated fake .ssr-shell shadow HTML pattern',
    pattern: /\.ssr-shell\b/,
  },
]

function collectAllSkillFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectAllSkillFiles(abs))
    } else if (entry.isFile() && /\.(md|ya?ml|json)$/i.test(entry.name)) {
      results.push(abs)
    }
  }
  return results
}

describe('Bundled 14 skills/** hygiene & CLI contract parity', () => {
  const runtime = createCliRuntime({
    cwd: REPO_ROOT,
    pluginDirs: PLUGIN_DIRS,
  })
  const skills = loadAvailableSkills(SKILLS_DIR)
  const skillIdSet = new Set(skills.map((s) => s.id))

  it('discovers all 14 bundled skills with valid manifests and zero private/ghost leaks across all files', () => {
    expect(existsSync(SKILLS_DIR)).toBe(true)
    expect(skills.length).toBe(14)

    const files = collectAllSkillFiles(SKILLS_DIR)
    expect(files.length).toBeGreaterThanOrEqual(28)

    const leaks: string[] = []
    for (const absFile of files) {
      expect(statSync(absFile).isFile()).toBe(true)
      const rel = relative(REPO_ROOT, absFile)
      const text = readFileSync(absFile, 'utf8')
      for (const { label, pattern } of FORBIDDEN_SKILL_LEAK_PATTERNS) {
        const match = pattern.exec(text)
        if (match) {
          leaks.push(`${rel}: matched ${label} ("${match[0]}")`)
        }
      }
    }
    expect(leaks).toEqual([])
  })

  it('ensures every skill name referenced in wf-saas-qa-repair/SKILL.md resolves to a real bundled skill', () => {
    const wfQaMd = readFileSync(join(SKILLS_DIR, 'wf-saas-qa-repair', 'SKILL.md'), 'utf8')
    const compositionBlock =
      wfQaMd.split('## L1 / L2 Skill Composition')[1]?.split('## Ordered Steps')[0] ?? ''
    expect(compositionBlock.length).toBeGreaterThan(20)

    const referencedSkillIds = Array.from(
      compositionBlock.matchAll(/`((?:aisaaskit|seo-geo|wf)-[a-z0-9-]+)`/g),
      (m) => m[1],
    )
    expect(referencedSkillIds.length).toBeGreaterThanOrEqual(4)
    for (const refId of referencedSkillIds) {
      expect(skillIdSet.has(refId), `Unknown skill "${refId}" in wf-saas-qa-repair/SKILL.md`).toBe(
        true,
      )
    }
  })

  it('verifies every manifest.yaml requires.commands ID and every aisaaskit CLI subcommand + flag in SKILL.md and references/*.md resolves to a registered command', () => {
    const loadedPlugins = runtime.pluginStatuses.filter((p) => p.status === 'loaded')
    expect(loadedPlugins.map((p) => p.service).sort()).toEqual(['game', 'ml'])

    const violations: string[] = []
    let verifiedInvocations = 0

    for (const skill of skills) {
      for (const cmdId of skill.requires.commands) {
        if (!runtime.registry.hasCommandId(cmdId)) {
          violations.push(`${skill.id}/manifest.yaml -> unknown command ID "${cmdId}"`)
        }
      }

      const docFiles = ['SKILL.md', ...skill.reference_files]
      for (const relDoc of docFiles) {
        const absDoc = join(skill.dir, relDoc)
        const markdown = readFileSync(absDoc, 'utf8')
        const invocations = extractCliInvocationsFromMarkdown(markdown)

        for (const inv of invocations) {
          verifiedInvocations++
          if (inv.tokens[0] === 'schema') {
            continue
          }
          const matched = runtime.registry.matchCommand(inv.tokens)
          if (!matched.command) {
            violations.push(
              `${skill.id}/${relDoc} -> unresolved CLI subcommand "${inv.raw}" (tokens: ${inv.tokens.join(' ')})`,
            )
            continue
          }

          const spec = matched.command.spec
          const props =
            ((spec.inputSchema as { properties?: Record<string, unknown> } | undefined)
              ?.properties as Record<string, unknown> | undefined) ?? {}
          const declaredFlags = new Set<string>()
          for (const k of Object.keys(props)) {
            declaredFlags.add(k)
            declaredFlags.add(k.replace(/_/g, '-'))
            declaredFlags.add(k.replace(/-/g, '_'))
          }

          for (const variant of inv.variants ?? []) {
            if (variant.isHelp) continue
            for (const flag of variant.longFlags) {
              if (!declaredFlags.has(flag) && !SKILL_DOC_GLOBAL_FLAGS.has(flag)) {
                violations.push(
                  `${skill.id}/${relDoc} -> unknown flag "--${flag}" on ${spec.id} in "${variant.raw}"`,
                )
              }
            }
            if (variant.longFlags.includes('dry-run') && !spec.supports.dryRun) {
              violations.push(
                `${skill.id}/${relDoc} -> unsupported --dry-run on ${spec.id} in "${variant.raw}"`,
              )
            }
          }
        }
      }
    }

    expect(verifiedInvocations).toBeGreaterThanOrEqual(150)
    expect(violations).toEqual([])
  })

  it('passes `aisaaskit doctor --scope skills --json` with bundled ml and game plugins loaded', async () => {
    const res = await runCli(
      [
        'doctor',
        '--scope',
        'skills',
        '--plugins-dir',
        PLUGIN_DIRS[0],
        '--plugins-dir',
        PLUGIN_DIRS[1],
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.healthy).toBe(true)
    const failedChecks = parsed.data.checks.filter((c) => !c.ok)
    expect(failedChecks).toEqual([])
  })
})
