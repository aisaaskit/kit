import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface ResolveConfigDirOptions {
  homeOverride?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Resolve the effective home directory honoring:
 * homeOverride > AISAAS_HOME_DIR > HOME > os.homedir()
 */
export function resolveHomeDir(opts?: ResolveConfigDirOptions): string {
  const env = opts?.env ?? process.env
  const homeOverride = opts?.homeOverride?.trim()
  if (homeOverride) {
    return resolve(homeOverride)
  }
  const aisaasHome = env.AISAAS_HOME_DIR?.trim()
  if (aisaasHome) {
    return resolve(aisaasHome)
  }
  const envHome = env.HOME?.trim()
  if (envHome) {
    return resolve(envHome)
  }
  return homedir()
}

/**
 * Single canonical AISaaS config directory resolver honoring strict precedence:
 * homeOverride > AISAAS_CONFIG_DIR > AISAAS_HOME_DIR > XDG_CONFIG_HOME/aisaas > HOME/.config/aisaas
 */
export function resolveConfigDir(opts?: ResolveConfigDirOptions): string {
  const env = opts?.env ?? process.env
  const homeOverride = opts?.homeOverride?.trim()
  if (homeOverride) {
    return join(resolve(homeOverride), '.config', 'aisaas')
  }
  const aisaasConfigDir = env.AISAAS_CONFIG_DIR?.trim()
  if (aisaasConfigDir) {
    return resolve(aisaasConfigDir)
  }
  const aisaasHome = env.AISAAS_HOME_DIR?.trim()
  if (aisaasHome) {
    return join(resolve(aisaasHome), '.config', 'aisaas')
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfigHome) {
    return join(resolve(xdgConfigHome), 'aisaas')
  }
  const envHome = env.HOME?.trim()
  if (envHome) {
    return join(resolve(envHome), '.config', 'aisaas')
  }
  return join(homedir(), '.config', 'aisaas')
}

export function resolveConfigFile(filename: string, opts?: ResolveConfigDirOptions): string {
  return join(resolveConfigDir(opts), filename)
}
