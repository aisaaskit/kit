import { executePseoPluginCommand } from './dist/cli.js'

export async function execute(commandId, ctx = {}) {
  return executePseoPluginCommand(commandId, ctx)
}
