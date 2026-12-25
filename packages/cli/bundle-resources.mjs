import { cpSync, existsSync, rmSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Only stage distributable templates and Skill files during pack.
// Preserve *.example files (.env.example, .dev.vars.example) while excluding local secrets/artifacts.
const here = fileURLToPath(new URL('.', import.meta.url))
const isClean = process.argv[2] === 'clean'

if (!isClean) {
  const binEntry = resolve(here, 'dist', 'bin.js')
  if (!existsSync(binEntry)) {
    throw new Error(
      `bundle-resources: expected compiled CLI entrypoint at ${binEntry}; build @aisaaskit/cli before bundling.`,
    )
  }
}

const EXCLUDED_SEGMENT_RE =
  /^(?:node_modules|dist|\.wrangler|\.astro|\.git|\.DS_Store|\.gitignore|\.env(?:\..+)?|\.dev\.vars(?:\..+)?)$/
const EXCLUDED_EXT_RE = /\.(?:log|tsbuildinfo)$/
const EXCLUDED_AISAAS_REL_RE =
  /(?:^|\/)\.aisaas\/(?:state|walkthrough|evidence|screenshots[^/]*|backups|graph\.json|local\.sqlite[^/]*)(?:\/|$)/

function shouldInclude(srcRoot, candidatePath) {
  const rel = relative(srcRoot, candidatePath).replace(/\\/g, '/')
  if (!rel) return true
  const name = basename(candidatePath)
  if (name.endsWith('.example')) return true
  if (EXCLUDED_SEGMENT_RE.test(name)) return false
  if (EXCLUDED_EXT_RE.test(name)) return false
  if (EXCLUDED_AISAAS_REL_RE.test(rel)) return false
  return true
}

for (const entry of ['templates', 'skills']) {
  const srcRoot = resolve(here, '../..', entry)
  const output = resolve(here, 'dist', entry)
  rmSync(output, { recursive: true, force: true })
  if (!isClean) {
    cpSync(srcRoot, output, {
      recursive: true,
      filter: (p) => shouldInclude(srcRoot, p),
    })
  }
}
