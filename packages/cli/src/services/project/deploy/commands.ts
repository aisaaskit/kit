import { CommandRegistry } from '../../../core/registry.js'
import {
  DEPLOY_PLAN_SPEC,
  DEPLOY_PUSH_SPEC,
  DEPLOY_RELEASES_SPEC,
  DEPLOY_ROLLBACK_SPEC,
  DEPLOY_SHIP_SPEC,
  DEPLOY_STATUS_SPEC,
  DEPLOY_VERIFY_SPEC,
} from './specs.js'
import { handleDeployPlan } from './plan.js'
import { handleDeployPush } from './push.js'
import { handleDeployReleases, handleDeployRollback, handleDeployStatus } from './releases.js'
import { handleDeployShip } from './ship.js'
import { handleDeployVerify } from './verify.js'

export function registerDeployService(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')

  registry.register(DEPLOY_PLAN_SPEC, handleDeployPlan, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_PUSH_SPEC, handleDeployPush, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_SHIP_SPEC, handleDeployShip, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_VERIFY_SPEC, handleDeployVerify, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_ROLLBACK_SPEC, handleDeployRollback, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_STATUS_SPEC, handleDeployStatus, { service: 'project', owner: 'builtin' })
  registry.register(DEPLOY_RELEASES_SPEC, handleDeployReleases, { service: 'project', owner: 'builtin' })
}
