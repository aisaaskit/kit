export {
  addExtensionCapability,
  addMcpServerCapability,
  verifyExtensionCapability,
  verifyMcpServerCapability,
  type AddExtensionCapabilityOptions,
  type AddExtensionCapabilityResult,
  type AddMcpServerCapabilityOptions,
  type AddMcpServerCapabilityResult,
} from '../mcp-extension-capabilities.js'

export type {
  AddAgentCapabilityOptions,
  AddAgentCapabilityResult,
  AddCreditsCapabilityOptions,
  AddCreditsCapabilityResult,
  AddEmailCapabilityOptions,
  AddEmailCapabilityResult,
  AgentWildcardRoutingCheck,
  CreditsWiringInspection,
  ExtensionArchiveVerificationResult,
  SandboxProviderKind,
  WireCreditsCommerceResult,
} from './types.js'

export {
  CREDITS_LEDGER_SQL_SCHEMA_CANONICAL,
  EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL,
  WORKSPACE_FS_SQL_SCHEMA_CANONICAL,
  collectServerSourceText,
  computeNextMigrationRelPath,
  syncGraphLock,
} from './shared.js'

export {
  hasPositiveNumericGuardrail,
  hasUnsafeInlineScript,
} from './guardrails.js'

export {
  capabilityReport,
  hasRuntimeCreditsModuleBinding,
  inspectAgentWildcardRouting,
  inspectCreditsWiring,
  isAgentSandboxEnabled,
  probeCapabilities,
  verifyAgentCapability,
  verifyExtensionArchiveRoot,
} from './inspect.js'

export { addAgentCapability } from './agent.js'

export {
  addCreditsCapability,
  wireCreditsIntoCommerceSource,
  wireCreditsRouteIntoServerIndex,
} from './credits.js'

export { addEmailCapability } from './email.js'
