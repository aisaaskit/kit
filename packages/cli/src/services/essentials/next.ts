import type { CommandRegistry } from '../../core/registry.js'
import { handleLifecycleNext, NEXT_SPEC } from '../project/lifecycle-next.js'

export function registerBaseNextCommand(registry: CommandRegistry): void {
  registry.register(
    NEXT_SPEC,
    (ctx) => handleLifecycleNext(NEXT_SPEC.id, ctx),
    { service: 'base', owner: 'builtin' },
  )
}
