import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import {
  renderAgentChatTsxSource,
  renderCopilotPageTsxSource,
} from '../agent-chat-react.js'
import type {
  AddAgentCapabilityOptions,
  AddAgentCapabilityResult,
  SandboxProviderKind,
} from './types.js'
import {
  WORKSPACE_FS_SQL_SCHEMA_CANONICAL,
  computeNextMigrationRelPath,
  inferProjectSlug,
  migrationContainsAnyMarker,
  stripSourceComments,
} from './shared.js'
import { capabilityReport, isAgentSandboxEnabled } from './inspect.js'
import {
  renderAgentEvalSuiteSource,
  renderAgentServerSource,
} from './agent-templates.js'

const AGENT_REQUIRED_ENV_VARS = ['AI_GATEWAY_URL', 'AI_API_KEY'] as const
const AGENT_OPTIONAL_EDGE_ENV_VARS = [
  'AI_MODEL',
  'MCP_SERVER_URL',
  'MCP_SERVERS_JSON',
  'AGENT_SKILLS_JSON',
] as const
const AGENT_OPTIONAL_SANDBOX_ENV_VARS = ['SANDBOX_URL', 'SANDBOX_API_KEY'] as const
const AGENT_ROUTES = [
  '/api/agent/chat',
  '/api/agent/approve',
  '/api/agent/sessions/:id',
  '/api/agent/files',
  '/api/agent/files/download',
  '/api/agent/sessions',
] as const

const WRANGLER_SANDBOX_COMMENT_MARKER =
  'Cloudflare Containers / Durable Object SANDBOX binding'

const WRANGLER_SANDBOX_COMMENT_SNIPPET = [
  `  // ${WRANGLER_SANDBOX_COMMENT_MARKER} (uncomment when deploying Mode B container runtime):`,
  '  // "containers": [{ "class_name": "SandboxContainer", "image": "./Dockerfile.sandbox", "max_instances": 5 }],',
  '  // "durable_objects": { "bindings": [{ "name": "SANDBOX", "class_name": "SandboxContainer" }] },',
  '  // "migrations": [{ "tag": "v1-sandbox", "new_sqlite_classes": ["SandboxContainer"] }]',
].join('\n')

function patchServerEntryWithAgentRoutes(source: string): {
  next: string
  changed: boolean
  wired: boolean
} {
  if (/\bregisterAgentRoutes\s*\(/.test(source)) {
    return { next: source, changed: false, wired: true }
  }

  const appDeclMatch = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Hono\b/.exec(source)
  const appVar = appDeclMatch?.[1] ?? 'app'
  const canWire =
    Boolean(appDeclMatch) ||
    /\bregisterCommerce\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source) ||
    /\bregisterWorkspace\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source)
  if (!canWire) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  if (!/\bfrom\s+['"]\.\/agent(?:\.js)?['"]/.test(next)) {
    const importLine = `import { registerAgentRoutes } from './agent.js'`
    const importMatches = Array.from(next.matchAll(/^import\s+[^\n]+$/gm))
    if (importMatches.length > 0) {
      const last = importMatches[importMatches.length - 1]!
      const insertPos = (last.index ?? 0) + last[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  const escapedAppVar = appVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const appCatchAllRe = new RegExp(`^([ \\t]*${escapedAppVar}\\.all\\s*\\(\\s*['"]\\*['"])`, 'm')
  if (/^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterAgentRoutes($2)`,
    )
  } else if (/^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterAgentRoutes($2)`,
    )
  } else if (appCatchAllRe.test(next)) {
    next = next.replace(appCatchAllRe, `registerAgentRoutes(${appVar})\n\n$1`)
  } else if (appDeclMatch) {
    const declLineRe = new RegExp(
      `^([ \\t]*(?:export\\s+)?const\\s+${escapedAppVar}\\s*=\\s*new\\s+Hono[^\\n]*)$`,
      'm',
    )
    next = next.replace(declLineRe, `$1\nregisterAgentRoutes(${appVar})`)
  }

  return { next, changed: next !== source, wired: /\bregisterAgentRoutes\s*\(/.test(next) }
}

function patchServerEntryWithCopilotRoute(source: string): {
  next: string
  changed: boolean
} {
  let next = source

  if (
    /\bfunction\s+resolveRouteSeo\s*\(/.test(next) &&
    !/cleanPath\s*===\s*['"]\/copilot['"]/.test(next)
  ) {
    const copilotSeoBlock = [
      `  if (cleanPath === '/copilot') {`,
      `    return {`,
      `      title: clampTitle(\`AI Copilot — \${appName}\`),`,
      `      description: \`Interactive AI copilot workspace for \${appName}.\`,`,
      `      canonicalPath: '/copilot',`,
      `      noindex: true,`,
      `      jsonLd: [],`,
      `    }`,
      `  }`,
    ].join('\n')
    const notFoundReturnRe = /^([ \t]*return\s*\{\s*\n[ \t]*title:\s*clampTitle\(`Page Not Found)/m
    if (notFoundReturnRe.test(next)) {
      next = next.replace(notFoundReturnRe, `${copilotSeoBlock}\n$1`)
    }
  }

  if (
    /\bPRERENDERED_STATIC_ROUTES\s*=\s*new\s+Set/.test(next) &&
    !/PRERENDERED_STATIC_ROUTES\s*=\s*new\s+Set[\s\S]*?['"]\/copilot['"]/.test(next)
  ) {
    next = next.replace(
      /(const\s+PRERENDERED_STATIC_ROUTES\s*=\s*new\s+Set(?:<[^>]+>)?\(\[[\s\S]*?)(^[ \t]*\]\))/m,
      `$1  '/copilot',\n$2`,
    )
  }

  return { next, changed: next !== source }
}

function patchAppTsxWithCopilotRoute(source: string): {
  next: string
  changed: boolean
  wired: boolean
} {
  if (/case\s+['"]\/copilot['"]\s*:/.test(source)) {
    return { next: source, changed: false, wired: true }
  }

  const pageSwitchDefaultRe =
    /^([ \t]*case\s+['"]\/refund-policy['"]\s*:\s*\n[ \t]*return\s+<LegalPage\s+kind="refund-policy"\s*\/>\s*\n)([ \t]*default\s*:\s*\n[ \t]*return\s+<NotFoundPage\s*\/>)/m
  const genericNotFoundDefaultRe =
    /^([ \t]*default\s*:\s*\n[ \t]*return\s+<NotFoundPage\s*\/>)/m

  if (!pageSwitchDefaultRe.test(source) && !genericNotFoundDefaultRe.test(source)) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  if (!/\bCopilotPage\b/.test(next)) {
    const importLine = `import { CopilotPage } from './pages/CopilotPage'`
    const pageImports = Array.from(next.matchAll(/^import\s+[^\n]*['"]\.\/pages\/[^'"]+['"]$/gm))
    const allImports = Array.from(next.matchAll(/^import\s+[^\n]+$/gm))
    const anchor =
      pageImports.length > 0
        ? pageImports[pageImports.length - 1]!
        : allImports.length > 0
          ? allImports[allImports.length - 1]!
          : null
    if (anchor) {
      const insertPos = (anchor.index ?? 0) + anchor[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  if (pageSwitchDefaultRe.test(next)) {
    next = next.replace(
      pageSwitchDefaultRe,
      `$1    case '/copilot':\n      return <CopilotPage />\n$2`,
    )
  } else {
    next = next.replace(
      genericNotFoundDefaultRe,
      `    case '/copilot':\n      return <CopilotPage />\n$1`,
    )
  }

  if (
    /\bfunction\s+resolveDocumentTitle\s*\(/.test(next) &&
    !/case\s+['"]\/copilot['"]\s*:\s*\n[ \t]*return\s+clampTitle\(`AI Copilot/.test(next)
  ) {
    const titleDefaultRe =
      /^([ \t]*default\s*:\s*\n[ \t]*return\s+clampTitle\(`Page Not Found)/m
    if (titleDefaultRe.test(next)) {
      next = next.replace(
        titleDefaultRe,
        `    case '/copilot':\n      return clampTitle(\`AI Copilot — \${APP_NAME}\`)\n$1`,
      )
    }
  }

  return {
    next,
    changed: next !== source,
    wired: /case\s+['"]\/copilot['"]\s*:/.test(next),
  }
}

function patchEntryServerWithCopilotRoute(source: string): {
  next: string
  changed: boolean
} {
  if (
    !/\bPRERENDER_ROUTES\s*=\s*\[/.test(source) ||
    /PRERENDER_ROUTES\s*=\s*\[[\s\S]*?['"]\/copilot['"]/.test(source)
  ) {
    return { next: source, changed: false }
  }
  const next = source.replace(
    /(export\s+const\s+PRERENDER_ROUTES\s*=\s*\[[\s\S]*?)(^[ \t]*\](?:\s+as\s+const)?)/m,
    `$1  '/copilot',\n$2`,
  )
  return { next, changed: next !== source }
}

function updateAgentConfigSafe(
  content: string,
  withSandbox: boolean,
): {
  next: string
  capabilities: string[]
  changed: boolean
  customAst: boolean
  snippet?: string
} {
  let next = content
  let capabilities: string[] = []
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = next.match(capArrayRe)

  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes('agent')) {
      capabilities = existing
    } else {
      capabilities = [...existing, 'agent']
      const formatted = `capabilities: [${capabilities.map((c) => `'${c}'`).join(', ')}]`
      next = next.replace(capArrayRe, formatted)
    }
  } else if (/\bcapabilities\s*:/.test(next)) {
    return {
      next: content,
      capabilities: [],
      changed: false,
      customAst: true,
      snippet: withSandbox
        ? `capabilities: ['agent'], agent: { sandbox: true },`
        : `capabilities: ['agent'],`,
    }
  } else {
    const capLine = `  capabilities: ['agent'],\n`
    if (/^\s*plugins\s*:/m.test(next)) {
      next = next.replace(/^(\s*plugins\s*:)/m, `${capLine}$1`)
      capabilities = ['agent']
    } else if (/\}\s*as\s+const/.test(next)) {
      next = next.replace(/(\}\s*as\s+const)/, `${capLine}$1`)
      capabilities = ['agent']
    } else if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(next)) {
      const lastBrace = next.lastIndexOf('}')
      next = next.slice(0, lastBrace) + capLine + next.slice(lastBrace)
      capabilities = ['agent']
    } else {
      return {
        next: content,
        capabilities: [],
        changed: false,
        customAst: true,
        snippet: withSandbox
          ? `capabilities: ['agent'], agent: { sandbox: true },`
          : `capabilities: ['agent'],`,
      }
    }
  }

  if (withSandbox) {
    const hasSandboxTrue = /\bagent\s*:\s*\{[^}]*\bsandbox\s*:\s*true\b/.test(
      stripSourceComments(next),
    )
    if (!hasSandboxTrue) {
      if (/\bagent\s*:\s*\{[^}]*\}/.test(next)) {
        next = next.replace(/\bagent\s*:\s*\{[^}]*\}/, `agent: { mode: 'sandbox', sandbox: true }`)
      } else {
        const agentLine = `  agent: { mode: 'sandbox', sandbox: true },\n`
        if (/^\s*plugins\s*:/m.test(next)) {
          next = next.replace(/^(\s*plugins\s*:)/m, `${agentLine}$1`)
        } else if (/\}\s*as\s+const/.test(next)) {
          next = next.replace(/(\}\s*as\s+const)/, `${agentLine}$1`)
        } else {
          const lastBrace = next.lastIndexOf('}')
          if (lastBrace !== -1) {
            next = next.slice(0, lastBrace) + agentLine + next.slice(lastBrace)
          }
        }
      }
    }
  }

  return {
    next,
    capabilities,
    changed: next !== content,
    customAst: false,
  }
}

export function addAgentCapability(
  dir: string,
  options: AddAgentCapabilityOptions = {},
): AddAgentCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const updateUi = Boolean(options.updateUi)
  const sandboxProvider: SandboxProviderKind = options.sandboxProvider ?? 'auto'
  const wasSandboxEnabled = isAgentSandboxEnabled(targetDir)
  const effectiveWithSandbox =
    Boolean(options.withSandbox) ||
    Boolean(options.sandboxProvider) ||
    wasSandboxEnabled
  const mode: 'edge' | 'sandbox' = effectiveWithSandbox ? 'sandbox' : 'edge'
  const projectId = inferProjectSlug(targetDir)

  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  const writeIfChanged = (relPath: string, nextContent: string): void => {
    const absPath = resolve(targetDir, relPath)
    const current = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null
    if (current !== nextContent) {
      if (!dryRun) {
        mkdirSync(dirname(absPath), { recursive: true })
        writeFileSync(absPath, nextContent, 'utf8')
      }
      filesWritten.push(relPath)
    }
  }

  const writeIfMissing = (
    relPath: string,
    nextContent: string,
    opts?: { allowUpgradeIfMatches?: string },
  ): void => {
    const absPath = resolve(targetDir, relPath)
    if (existsSync(absPath)) {
      const current = readFileSync(absPath, 'utf8')
      if (!force) {
        const canUpgradeUnmodified =
          opts?.allowUpgradeIfMatches !== undefined && current === opts.allowUpgradeIfMatches
        if (!canUpgradeUnmodified) {
          alreadyScaffoldedFiles.push(relPath)
          return
        }
      }
      if (current === nextContent) return
    }
    if (!dryRun) {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, nextContent, 'utf8')
    }
    filesWritten.push(relPath)
  }

  const resolveAgentComponentRelPath = (): string => {
    if (existsSync(resolve(targetDir, 'src', 'components', 'AgentChat.tsx'))) {
      return 'src/components/AgentChat.tsx'
    }
    if (existsSync(resolve(targetDir, 'web', 'src', 'components', 'AgentChat.tsx'))) {
      return 'web/src/components/AgentChat.tsx'
    }
    return !existsSync(resolve(targetDir, 'web', 'src')) && existsSync(resolve(targetDir, 'src', 'pages'))
      ? 'src/components/AgentChat.tsx'
      : 'web/src/components/AgentChat.tsx'
  }

  const resolveCopilotPageRelPath = (): string => {
    if (existsSync(resolve(targetDir, 'src', 'pages', 'CopilotPage.tsx'))) {
      return 'src/pages/CopilotPage.tsx'
    }
    if (existsSync(resolve(targetDir, 'web', 'src', 'pages', 'CopilotPage.tsx'))) {
      return 'web/src/pages/CopilotPage.tsx'
    }
    return !existsSync(resolve(targetDir, 'web', 'src')) && existsSync(resolve(targetDir, 'src', 'pages'))
      ? 'src/pages/CopilotPage.tsx'
      : 'web/src/pages/CopilotPage.tsx'
  }

  if (updateUi) {
    const componentRelPath = resolveAgentComponentRelPath()
    const copilotRelPath = resolveCopilotPageRelPath()
    writeIfChanged(componentRelPath, renderAgentChatTsxSource())
    writeIfChanged(copilotRelPath, renderCopilotPageTsxSource())

    const alreadyUpToDate = filesWritten.length === 0
    if (alreadyUpToDate) {
      notices.push('Agent UI files are already up to date (server/agent.ts and config left untouched).')
    } else {
      notices.push(
        `${dryRun ? 'Planned' : 'Updated'} Agent UI files only (${filesWritten.join(', ')}); server/agent.ts and config left untouched.`,
      )
    }
    nextSteps.push('Run `aisaaskit project verify --json` to verify CSP and agent capability checks.')

    const postReport = dryRun ? null : capabilityReport(targetDir, 'agent')
    const serverIndexAbs = resolve(targetDir, 'server', 'index.ts')
    const serverWired =
      existsSync(serverIndexAbs) &&
      /\bregisterAgentRoutes\s*\(/.test(readFileSync(serverIndexAbs, 'utf8'))
    const envVarsRequired: string[] = [...AGENT_REQUIRED_ENV_VARS]
    const optionalEnvVars: string[] = effectiveWithSandbox
      ? [...AGENT_OPTIONAL_EDGE_ENV_VARS, ...AGENT_OPTIONAL_SANDBOX_ENV_VARS]
      : [...AGENT_OPTIONAL_EDGE_ENV_VARS]

    return {
      dir: targetDir,
      capability: 'agent',
      mode,
      with_sandbox: effectiveWithSandbox,
      update_ui: true,
      dry_run: dryRun,
      already_enabled: alreadyUpToDate,
      state: dryRun
        ? alreadyUpToDate
          ? 'installed'
          : 'planned'
        : postReport?.state === 'declared'
          ? 'declared'
          : 'installed',
      missing: dryRun ? [] : (postReport?.missing ?? []),
      files_written: filesWritten,
      modified_files: filesWritten,
      routes_scaffolded: [...AGENT_ROUTES],
      server_wired: serverWired,
      env_vars_required: envVarsRequired,
      required_env_vars: envVarsRequired,
      optional_env_vars: optionalEnvVars,
      env_vars_added: [],
      config_updated: false,
      capabilities: ['agent'],
      next_steps: nextSteps,
      notices,
    }
  }

  // 1. server/agent.ts (preserve existing customized file unless --force,
  //    or upgrading an untouched Mode A scaffold to Mode B --with-sandbox)
  const agentServerContent = renderAgentServerSource(
    projectId,
    effectiveWithSandbox,
    sandboxProvider,
  )
  writeIfMissing('server/agent.ts', agentServerContent, {
    ...(!wasSandboxEnabled && effectiveWithSandbox
      ? { allowUpgradeIfMatches: renderAgentServerSource(projectId, false, 'auto') }
      : {}),
  })

  // 2. Wire /api/agent/* and /copilot route SEO into server/index.ts if present
  const serverIndexRel = 'server/index.ts'
  const serverIndexAbs = resolve(targetDir, serverIndexRel)
  let serverWired = false
  if (existsSync(serverIndexAbs)) {
    const origIndex = readFileSync(serverIndexAbs, 'utf8')
    const patchedRoutes = patchServerEntryWithAgentRoutes(origIndex)
    const patchedCopilot = patchServerEntryWithCopilotRoute(patchedRoutes.next)
    serverWired = patchedRoutes.wired
    if (patchedRoutes.changed || patchedCopilot.changed) {
      if (!dryRun) {
        writeFileSync(serverIndexAbs, patchedCopilot.next, 'utf8')
      }
      filesWritten.push(serverIndexRel)
    }
  }
  nextSteps.push(
    'Run `pnpm install` to install newly added `@aisaaskit/agent` and `tsx` dependencies.',
  )
  nextSteps.push(
    'Run `pnpm run typecheck` to verify TypeScript types across the agent runtime and routes.',
  )
  if (!serverWired) {
    nextSteps.push(
      'Mount `registerAgentRoutes(app)` from `./agent.js` in `server/index.ts` to expose `/api/agent/*`.',
    )
  }

  // 3. CSP-safe React AgentChat.tsx + CopilotPage.tsx (zero inline scripts)
  const componentRelPath = resolveAgentComponentRelPath()
  const copilotRelPath = resolveCopilotPageRelPath()
  writeIfMissing(componentRelPath, renderAgentChatTsxSource())
  writeIfMissing(copilotRelPath, renderCopilotPageTsxSource())

  // 3a. Wire /copilot into tool-first web/src/App.tsx (and web/src/entry-server.tsx if present)
  const appTsxRel = copilotRelPath.startsWith('src/') ? 'src/App.tsx' : 'web/src/App.tsx'
  const appTsxAbs = resolve(targetDir, appTsxRel)
  let copilotAppWired = false
  if (existsSync(appTsxAbs)) {
    const origAppTsx = readFileSync(appTsxAbs, 'utf8')
    const patchedApp = patchAppTsxWithCopilotRoute(origAppTsx)
    copilotAppWired = patchedApp.wired
    if (patchedApp.changed) {
      if (!dryRun) {
        writeFileSync(appTsxAbs, patchedApp.next, 'utf8')
      }
      filesWritten.push(appTsxRel)
    }
  }
  const entryServerRel = copilotRelPath.startsWith('src/')
    ? 'src/entry-server.tsx'
    : 'web/src/entry-server.tsx'
  const entryServerAbs = resolve(targetDir, entryServerRel)
  if (copilotAppWired && existsSync(entryServerAbs)) {
    const origEntryServer = readFileSync(entryServerAbs, 'utf8')
    const patchedEntry = patchEntryServerWithCopilotRoute(origEntryServer)
    if (patchedEntry.changed) {
      if (!dryRun) {
        writeFileSync(entryServerAbs, patchedEntry.next, 'utf8')
      }
      filesWritten.push(entryServerRel)
    }
  }

  // 3b. Agent evaluation suite scaffold (positive + approval guardrail + canary anti-lie)
  writeIfMissing('tests/agent.eval.ts', renderAgentEvalSuiteSource(projectId))

  // 3b-ii. Ensure @aisaaskit/agent dependency and pin local tsx devDependency in package.json
  const pkgJsonRel = 'package.json'
  const pkgJsonAbs = resolve(targetDir, pkgJsonRel)
  if (existsSync(pkgJsonAbs)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonAbs, 'utf8')) as Record<string, unknown>
      const deps =
        pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
          ? ({ ...(pkg.dependencies as Record<string, string>) })
          : {}
      const devDeps =
        pkg.devDependencies &&
        typeof pkg.devDependencies === 'object' &&
        !Array.isArray(pkg.devDependencies)
          ? ({ ...(pkg.devDependencies as Record<string, string>) })
          : {}
      let pkgChanged = false
      if (!deps['@aisaaskit/agent'] && !devDeps['@aisaaskit/agent']) {
        deps['@aisaaskit/agent'] = `^${CLI_VERSION}`
        pkg.dependencies = Object.fromEntries(
          Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)),
        )
        pkgChanged = true
      }
      if (!deps.tsx && !devDeps.tsx) {
        devDeps.tsx = '4.19.3'
        pkg.devDependencies = Object.fromEntries(
          Object.entries(devDeps).sort(([a], [b]) => a.localeCompare(b)),
        )
        pkgChanged = true
      }
      if (pkgChanged) {
        if (!dryRun) {
          writeFileSync(pkgJsonAbs, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        }
        filesWritten.push(pkgJsonRel)
      }
    } catch {
      // ignore malformed package.json
    }
  }

  // 3c. Canonical SQL workspace_fs migration (idempotent: skip if already present)
  if (!migrationContainsAnyMarker(targetDir, ['agent_workspace_files', 'aisaas_workspace_files'])) {
    const workspaceFsMigRel = computeNextMigrationRelPath(targetDir, 'workspace_fs')
    const workspaceFsMigAbs = resolve(targetDir, workspaceFsMigRel)
    if (!dryRun) {
      mkdirSync(dirname(workspaceFsMigAbs), { recursive: true })
      writeFileSync(workspaceFsMigAbs, WORKSPACE_FS_SQL_SCHEMA_CANONICAL, 'utf8')
    }
    filesWritten.push(workspaceFsMigRel)
  }

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 4. Append env placeholders to .dev.vars.example if missing
  const envVarsRequired: string[] = [...AGENT_REQUIRED_ENV_VARS]
  const optionalEnvVars: string[] = effectiveWithSandbox
    ? [...AGENT_OPTIONAL_EDGE_ENV_VARS, ...AGENT_OPTIONAL_SANDBOX_ENV_VARS]
    : [...AGENT_OPTIONAL_EDGE_ENV_VARS]
  const optionalAgentEnvComments: Record<string, string> = {
    AI_MODEL: '# optional (defaults to gpt-4o-mini)',
    MCP_SERVER_URL: '# optional (single remote MCP HTTP server URL)',
    MCP_SERVERS_JSON: '# optional (JSON array of public/authenticated MCP servers: [{"name":"docs","url":"https://..."}])',
    AGENT_SKILLS_JSON: '# optional (JSON array of public SKILL.md URLs or skill objects for runtime progressive disclosure)',
    SANDBOX_URL: '# optional (local dev / single-tenant HTTP sandbox endpoint for Mode B)',
    SANDBOX_API_KEY: '# optional (auth token for SANDBOX_URL)',
  }
  const exampleEnvVars: string[] = [...envVarsRequired, ...optionalEnvVars]
  const devVarsExampleRel = '.dev.vars.example'
  const devVarsExampleAbs = resolve(targetDir, devVarsExampleRel)
  const existingDevVars = existsSync(devVarsExampleAbs) ? readFileSync(devVarsExampleAbs, 'utf8') : ''
  const missingExampleVars = exampleEnvVars.filter(
    (key) => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(existingDevVars),
  )
  if (missingExampleVars.length > 0) {
    const header = effectiveWithSandbox
      ? '# @aisaaskit/agent & @aisaaskit/agent/sandbox environment variables'
      : '# @aisaaskit/agent environment variables'
    const lines: string[] = []
    if (!existingDevVars.includes('# @aisaaskit/agent')) {
      lines.push(header)
    }
    for (const key of missingExampleVars) {
      const comment = optionalAgentEnvComments[key]
      lines.push(comment ? `${key}= ${comment}` : `${key}=`)
    }
    const prefix =
      existingDevVars.length === 0
        ? ''
        : existingDevVars.endsWith('\n\n')
          ? ''
          : existingDevVars.endsWith('\n')
            ? '\n'
            : '\n\n'
    const nextDevVars = `${existingDevVars}${prefix}${lines.join('\n')}\n`
    if (!dryRun) {
      writeFileSync(devVarsExampleAbs, nextDevVars, 'utf8')
    }
    filesWritten.push(devVarsExampleRel)
  }

  // 4b. Ensure .gitignore does not ignore .dev.vars.example when .dev.vars* is present
  const gitignoreRel = '.gitignore'
  const gitignoreAbs = resolve(targetDir, gitignoreRel)
  if (existsSync(gitignoreAbs)) {
    const origGitignore = readFileSync(gitignoreAbs, 'utf8')
    const gitignoreLines = origGitignore.split(/\r?\n/).map((line) => line.trim())
    const hasDevVarsWildcard = gitignoreLines.some((line) => /^\/?\.dev\.vars(?:\*|\.\*)$/.test(line))
    const hasUnignoreExample = gitignoreLines.some((line) => /^!\/?\.dev\.vars\.example$/.test(line))
    if (hasDevVarsWildcard && !hasUnignoreExample) {
      const separator = origGitignore.length === 0 || origGitignore.endsWith('\n') ? '' : '\n'
      const nextGitignore = `${origGitignore}${separator}!.dev.vars.example\n`
      if (!dryRun) {
        writeFileSync(gitignoreAbs, nextGitignore, 'utf8')
      }
      filesWritten.push(gitignoreRel)
    }
  }

  // 5. Mode B (--with-sandbox): append commented SANDBOX Container Durable Object snippet to wrangler config
  if (effectiveWithSandbox) {
    const resolvedWrangler = resolveWranglerConfigPath(targetDir)
    const wranglerRel = resolvedWrangler?.relative ?? 'wrangler.jsonc'
    const wranglerAbs = resolvedWrangler?.absolute ?? resolve(targetDir, wranglerRel)
    if (
      existsSync(wranglerAbs) &&
      (wranglerAbs.endsWith('.jsonc') || wranglerAbs.endsWith('.json'))
    ) {
      const origWrangler = readFileSync(wranglerAbs, 'utf8')
      if (
        !origWrangler.includes(WRANGLER_SANDBOX_COMMENT_MARKER) &&
        !/["']SANDBOX["']/.test(origWrangler)
      ) {
        const lastBrace = origWrangler.lastIndexOf('}')
        if (lastBrace !== -1) {
          const before = origWrangler.slice(0, lastBrace).replace(/[ \t]*$/, '')
          const sep = before.endsWith('\n') ? '' : '\n'
          const nextWrangler = `${before}${sep}${WRANGLER_SANDBOX_COMMENT_SNIPPET}\n${origWrangler.slice(lastBrace)}`
          if (!dryRun) {
            writeFileSync(wranglerAbs, nextWrangler, 'utf8')
          }
          filesWritten.push(wranglerRel)
        }
      }
    }
    if (sandboxProvider === 'e2b') {
      nextSteps.push(
        `Install \`e2b\` (\`pnpm add e2b\`), ensure \`compatibility_flags: ["nodejs_compat"]\` is enabled in \`${wranglerRel}\`, and set \`E2B_API_KEY\` via \`wrangler secret put E2B_API_KEY\`.`,
      )
    } else if (sandboxProvider === 'cloudflare') {
      nextSteps.push(
        `Install \`@cloudflare/sandbox\`, uncomment the \`SANDBOX\` Container Durable Object binding in \`${wranglerRel}\`, and pass \`getSandbox(env.SANDBOX, id)\` to \`createCloudflareNativeSandboxAdapter\`.`,
      )
    } else {
      nextSteps.push(
        `Optional for local dev / CI execution: set \`SANDBOX_URL\` and \`SANDBOX_API_KEY\` in \`.dev.vars\`; for public multi-tenant production, uncomment the \`SANDBOX\` Durable Object binding in \`${wranglerRel}\` (Cloudflare Containers / \`createCloudflareNativeSandboxAdapter\`) or wire \`createE2BSandboxAdapter\`.`,
      )
    }
    nextSteps.push(
      'Run `aisaaskit console ai sandbox verify --dir . --json` to verify lazySandbox lifecycle, Protocol v2 UI/backend parity, and live runner/site health.',
    )
  }

  // 6. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['agent'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateAgentConfigSafe(origConfig, effectiveWithSandbox)
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      configSnippet = cfgRes.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'agent' manually: ${cfgRes.snippet}`,
      )
      nextSteps.push(`Add '${cfgRes.snippet}' to aisaas.config.ts.`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  } else {
    configSnippet = effectiveWithSandbox
      ? `capabilities: ['agent'], agent: { sandbox: true },`
      : `capabilities: ['agent'],`
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    const capMissing = !existingCaps.includes('agent')
    const existingAgentObj =
      profile.agent && typeof profile.agent === 'object' && !Array.isArray(profile.agent)
        ? (profile.agent as Record<string, unknown>)
        : undefined
    const agentMetaMatches =
      existingAgentObj?.mode === mode && existingAgentObj?.sandbox === effectiveWithSandbox

    if (capMissing || !agentMetaMatches) {
      if (capMissing) {
        profile.capabilities = [...existingCaps, 'agent']
      }
      profile.agent = {
        mode,
        sandbox: effectiveWithSandbox,
      }
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  nextSteps.push(
    `Configure required env vars ${envVarsRequired.join(', ')} in \`.dev.vars\` or Cloudflare Worker secrets (optional: ${optionalEnvVars.join(', ')}).`,
  )
  nextSteps.push(
    copilotAppWired
      ? `Open \`/copilot\` to test the wired \`<CopilotPage />\` (or embed \`<AgentChat />\` from \`${componentRelPath}\`) and run \`aisaaskit project verify --json\`.`
      : `Mount \`<CopilotPage />\` from \`${copilotRelPath}\` (or embed \`<AgentChat />\` from \`${componentRelPath}\`) in \`web/src/App.tsx\` and run \`aisaaskit project verify --json\`.`,
  )
  nextSteps.push(
    'Run `aisaaskit console ai eval run --json` to execute `tests/agent.eval.ts` (positive + approval guardrail + canary anti-lie checks).',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : capabilityReport(targetDir, 'agent')

  return {
    dir: targetDir,
    capability: 'agent',
    mode,
    with_sandbox: effectiveWithSandbox,
    ...(effectiveWithSandbox ? { sandbox_provider: sandboxProvider } : {}),
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    routes_scaffolded: [...AGENT_ROUTES],
    server_wired: serverWired,
    env_vars_required: envVarsRequired,
    required_env_vars: envVarsRequired,
    optional_env_vars: optionalEnvVars,
    env_vars_added: missingExampleVars,
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}
