import type { CommandRegistry } from '../../../core/registry.js'
import { registerSkillLocalCommands } from './register-local.js'
import { registerSkillRemoteCommands } from './register-remote.js'

export * from './types.js'
export * from './files.js'
export * from './parser.js'
export * from './doctor.js'

export function registerSkillService(registry: CommandRegistry): void {
  registry.registerService('skill', 'builtin')
  registerSkillLocalCommands(registry)
  registerSkillRemoteCommands(registry)
}
