import type { CommandRegistry } from '../../core/registry.js'
import {
  APP_ADD_SPEC,
  APP_ADOPT_SPEC,
  APP_BUILD_SPEC,
  APP_DEV_SPEC,
  APP_FREEZE_SPEC,
  APP_GRAPH_DIFF_SPEC,
  APP_GRAPH_EXPORT_SPEC,
  APP_GRAPH_PUSH_SPEC,
  APP_GRAPH_QUERY_SPEC,
  APP_INIT_SPEC,
  APP_INSPECT_SPEC,
  APP_LINK_SPEC,
  APP_LIST_SPEC,
  APP_LOGS_SPEC,
  APP_REGISTER_SPEC,
  APP_UPGRADE_SPEC,
  APP_VERIFY_SPEC,
} from './specs.js'
import { handleProjectInit } from './init.js'
import { handleProjectAdopt } from './adopt.js'
import { handleProjectAdd } from './add.js'
import { handleProjectVerify } from './verify.js'
import { handleProjectUpgrade } from './upgrade.js'
import {
  handleProjectBuild,
  handleProjectDev,
  handleProjectGraphDiff,
  handleProjectGraphExport,
  handleProjectGraphPush,
  handleProjectGraphQuery,
  handleProjectInspect,
  handleProjectLogs,
} from './lifecycle.js'
import {
  handleProjectFreeze,
  handleProjectLink,
  handleProjectList,
  handleProjectRegister,
} from './console.js'

export function registerProjectService(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')

  registry.register(APP_INIT_SPEC, handleProjectInit, { service: 'project', owner: 'builtin' })
  registry.register(APP_ADOPT_SPEC, handleProjectAdopt, { service: 'project', owner: 'builtin' })
  registry.register(APP_INSPECT_SPEC, handleProjectInspect, { service: 'project', owner: 'builtin' })
  registry.register(APP_VERIFY_SPEC, handleProjectVerify, { service: 'project', owner: 'builtin' })
  registry.register(APP_GRAPH_EXPORT_SPEC, handleProjectGraphExport, { service: 'project', owner: 'builtin' })
  registry.register(APP_GRAPH_QUERY_SPEC, handleProjectGraphQuery, { service: 'project', owner: 'builtin' })
  registry.register(APP_GRAPH_PUSH_SPEC, handleProjectGraphPush, { service: 'project', owner: 'builtin' })
  registry.register(APP_GRAPH_DIFF_SPEC, handleProjectGraphDiff, { service: 'project', owner: 'builtin' })
  registry.register(APP_ADD_SPEC, handleProjectAdd, { service: 'project', owner: 'builtin' })
  registry.register(APP_DEV_SPEC, handleProjectDev, { service: 'project', owner: 'builtin' })
  registry.register(APP_BUILD_SPEC, handleProjectBuild, { service: 'project', owner: 'builtin' })
  registry.register(APP_UPGRADE_SPEC, handleProjectUpgrade, { service: 'project', owner: 'builtin' })
  registry.register(APP_LIST_SPEC, handleProjectList, { service: 'project', owner: 'builtin' })
  registry.register(APP_LINK_SPEC, handleProjectLink, { service: 'project', owner: 'builtin' })
  registry.register(APP_REGISTER_SPEC, handleProjectRegister, { service: 'project', owner: 'builtin' })
  registry.register(APP_FREEZE_SPEC, handleProjectFreeze, { service: 'project', owner: 'builtin' })
  registry.register(APP_LOGS_SPEC, handleProjectLogs, { service: 'project', owner: 'builtin' })
}
