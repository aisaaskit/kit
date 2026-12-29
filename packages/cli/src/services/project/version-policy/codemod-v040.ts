import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { isSemverRangeStrictlyBelow } from '@aisaaskit/contracts'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'

export const WORKSPACE_UPGRADE_CORE_PACKAGES = ['@aisaaskit/core', '@aisaaskit/kit'] as const
export const WORKSPACE_UPGRADE_OPTIONAL_PACKAGES = [
  '@aisaaskit/agent',
  '@aisaaskit/game-sdk',
  '@aisaaskit/extractors',
  '@aisaaskit/contracts',
] as const

export type V040MigratedPackageName =
  | '@aisaaskit/agent'
  | '@aisaaskit/contracts'
  | '@aisaaskit/game-sdk'

const V040_EXACT_SUBPATH_REWRITES: Readonly<
  Record<string, { to: string; pkg: V040MigratedPackageName }>
> = {
  '@aisaaskit/kit/agent': { to: '@aisaaskit/agent', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/agent-eval': { to: '@aisaaskit/agent/eval', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/agent-skills': { to: '@aisaaskit/agent/skills', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/sandbox': { to: '@aisaaskit/agent/sandbox', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/workspace-fs': { to: '@aisaaskit/agent/workspace-fs', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/mcp-client': { to: '@aisaaskit/agent/mcp-client', pkg: '@aisaaskit/agent' },
  '@aisaaskit/kit/mcp-server': { to: '@aisaaskit/agent/mcp-server', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/agent': { to: '@aisaaskit/agent', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/agent-eval': { to: '@aisaaskit/agent/eval', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/agent-skills': { to: '@aisaaskit/agent/skills', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/sandbox': { to: '@aisaaskit/agent/sandbox', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/workspace-fs': { to: '@aisaaskit/agent/workspace-fs', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/mcp-client': { to: '@aisaaskit/agent/mcp-client', pkg: '@aisaaskit/agent' },
  '@aisaas/kit/mcp-server': { to: '@aisaaskit/agent/mcp-server', pkg: '@aisaaskit/agent' },
  '@aisaaskit/core/contracts': { to: '@aisaaskit/contracts', pkg: '@aisaaskit/contracts' },
  '@aisaas/core/contracts': { to: '@aisaaskit/contracts', pkg: '@aisaaskit/contracts' },
  '@aisaaskit/plugin-game/bridge': { to: '@aisaaskit/game-sdk/bridge', pkg: '@aisaaskit/game-sdk' },
  '@aisaaskit/plugin-game/types': { to: '@aisaaskit/game-sdk/types', pkg: '@aisaaskit/game-sdk' },
  '@aisaas/plugin-game/bridge': { to: '@aisaaskit/game-sdk/bridge', pkg: '@aisaaskit/game-sdk' },
  '@aisaas/plugin-game/types': { to: '@aisaaskit/game-sdk/types', pkg: '@aisaaskit/game-sdk' },
}

const V040_GAME_SDK_ADS_SPECIFIERS = new Set([
  '@aisaaskit/plugin-game/ads',
  '@aisaas/plugin-game/ads',
])
const V040_GAME_SDK_ADS_TARGET = '@aisaaskit/game-sdk/ads'
const V040_GAME_SDK_ADS_SYMBOLS = new Set([
  'generateAdSnippet',
  'AdSnippetConfig',
  'GeneratedAdSnippet',
])

// Exact symbols moved out of root `@aisaaskit/kit` (and `@aisaas/kit`) into `@aisaaskit/agent` in v0.4.0.
const V040_KIT_ROOT_MOVED_SYMBOLS = new Set<string>([
  'AGENT_SID_COOKIE_NAME',
  'AgentActorContext',
  'AgentApprovalAuditEntry',
  'AgentApprovalDecision',
  'AgentApprovalRequirement',
  'AgentApprovalRequirementDetails',
  'AgentApprovalRisk',
  'AgentApprovalRule',
  'AgentAttachmentRef',
  'AgentCompactionCheckpoint',
  'AgentCompactorInput',
  'AgentEvalApprovalPolicy',
  'AgentEvalAssertion',
  'AgentEvalAssertionResult',
  'AgentEvalAssertionTier',
  'AgentEvalCanaryCase',
  'AgentEvalCanaryResult',
  'AgentEvalCanarySummary',
  'AgentEvalCase',
  'AgentEvalCaseEnv',
  'AgentEvalCaseResult',
  'AgentEvalCompareOptions',
  'AgentEvalComparison',
  'AgentEvalComparisonVerdict',
  'AgentEvalContext',
  'AgentEvalCostAndLatency',
  'AgentEvalReport',
  'AgentEvalRubricCriterion',
  'AgentEvalRubricJudgeFn',
  'AgentEvalRubricVerdict',
  'AgentEvalStatus',
  'AgentEvalSuiteDefinition',
  'AgentEvalThresholds',
  'AgentEvalTotals',
  'AgentEvalVerdict',
  'AgentExecutionScope',
  'AgentFileSource',
  'AgentHandlers',
  'AgentHandlersOptions',
  'AgentHttpHandlerOptions',
  'AgentInstance',
  'AgentLoopOptions',
  'AgentMessage',
  'AgentMessageRole',
  'AgentOffloadedArtifact',
  'AgentOptions',
  'AgentPersistedRunEventLog',
  'AgentQuotaCheckContext',
  'AgentRequestRuntimeOverrides',
  'AgentResumeApprovalInput',
  'AgentRunInput',
  'AgentRunResult',
  'AgentRunRuntimeOverrides',
  'AgentSession',
  'AgentSessionRecord',
  'AgentSessionStatus',
  'AgentSessionStore',
  'AgentSessionSummary',
  'AgentSkillMetadata',
  'AgentSkillRegistry',
  'AgentSkillRegistryOptions',
  'AgentSkillSource',
  'AgentSkillSummary',
  'AgentSkillTool',
  'AgentSseRecordedFrame',
  'AgentSseResponseOptions',
  'AgentStopReason',
  'AgentStreamEvent',
  'AgentStreamEventEnvelope',
  'AgentTool',
  'AgentToolCall',
  'AgentToolChoice',
  'AgentToolContext',
  'AgentToolDefinition',
  'AgentToolEmitEvent',
  'AgentToolExecutionRecord',
  'AgentToolExecutionStatus',
  'AgentUploadedFile',
  'AgentWorkspaceFS',
  'ChatTurnOutcome',
  'ChatTurnParams',
  'CloudflareContainerExecProcessLike',
  'CloudflareContainerFilesLike',
  'CloudflareContainerLike',
  'CloudflareNativeFileReadOutput',
  'CloudflareNativeListedFile',
  'CloudflareNativeSandboxAdapterOptions',
  'CloudflareNativeSandboxClientLike',
  'CloudflareSandboxAdapterOptions',
  'ConsoleRegisteredMcpServer',
  'ConsoleRegisteredSkill',
  'ConsoleSandboxBillingPolicy',
  'CreateAgentSkillToolsOptions',
  'CreateArtifactReadToolOptions',
  'CreateDynamicAgentCapabilitiesOptions',
  'CreateMcpAgentToolsOptions',
  'CreateMcpRegistryAuthResponseOptions',
  'CreateSandboxToolsOptions',
  'CreateWorkspaceFsToolsOptions',
  'DEFAULT_AGENT_MAX_CHAT_ATTACHMENTS',
  'DEFAULT_AGENT_MAX_COST_USD',
  'DEFAULT_AGENT_MAX_STEPS',
  'DEFAULT_AGENT_MAX_TOOL_OUTPUT_DELTA_BYTES',
  'DEFAULT_AGENT_MAX_UPLOADS_PER_REQUEST',
  'DEFAULT_AGENT_MAX_UPLOAD_BYTES',
  'DEFAULT_AGENT_OUTPUTS_DIR',
  'DEFAULT_AGENT_OUTPUTS_PROMPT_HINT',
  'DEFAULT_AGENT_UPLOAD_DIR',
  'DEFAULT_ARTIFACT_READ_MAX_CHARS',
  'DEFAULT_ARTIFACT_READ_TOOL_NAME',
  'DEFAULT_COMPACT_TRIGGER_RATIO',
  'DEFAULT_MAX_CONTEXT_TOKENS',
  'DEFAULT_MAX_TOOL_OUTPUT_CHARS',
  'DEFAULT_MCP_MAX_BODY_BYTES',
  'DEFAULT_PRESERVE_RECENT_MESSAGES',
  'DEFAULT_SANDBOX_PRICING_USD_PER_SEC',
  'DynamicAgentCapabilitiesResolver',
  'DynamicAgentCapabilitiesSnapshot',
  'DynamicCapabilitiesCacheLike',
  'E2BCommandResultLike',
  'E2BSandboxAdapterOptions',
  'E2BSandboxFileEntryLike',
  'E2BSandboxLike',
  'ExpectBudgetUnderOptions',
  'ExpectToolsCalledOptions',
  'ExtractedMcpCredential',
  'FinalTextAssertionCheck',
  'GlamaManifestOptions',
  'GoldenCasePayload',
  'GoldenCaseRedactionOptions',
  'HonoMcpAppLike',
  'HostedMcpApiKeyAuthConfig',
  'HostedMcpBundle',
  'HostedMcpBundleConfig',
  'HostedMcpBundlePaths',
  'HttpSandboxAdapterOptions',
  'InlineAgentSkillSource',
  'IsQaAgentRequestOptions',
  'JsonSchemaObject',
  'LoadedAgentSkill',
  'MCP_CORS_ALLOW_HEADERS',
  'MCP_CORS_ALLOW_METHODS',
  'MCP_CORS_EXPOSE_HEADERS',
  'McpAgentTool',
  'McpAnalyticsTelemetryHookOptions',
  'McpAuthAnonymous',
  'McpAuthAuthenticated',
  'McpAuthInvalid',
  'McpAuthMode',
  'McpAuthResult',
  'McpBillingConfig',
  'McpCallToolResult',
  'McpClient',
  'McpClientError',
  'McpContentBlock',
  'McpCreditsLedgerLike',
  'McpErrorCode',
  'McpHandshakeTelemetryEvent',
  'McpHttpClientConfig',
  'McpInitializeResult',
  'McpPromptDescriptor',
  'McpQuotaCheckContext',
  'McpQuotaDecision',
  'McpQuotaErrorOptions',
  'McpResolvedBillingAccount',
  'McpResourceContents',
  'McpResourceDescriptor',
  'McpResourceInfo',
  'McpResourceTemplateDescriptor',
  'McpServerCardOptions',
  'McpServerCardToolSummary',
  'McpServerConfig',
  'McpServerEnvConfig',
  'McpServerFetchHandler',
  'McpServersEnvInput',
  'McpStructuredError',
  'McpTelemetryContext',
  'McpTelemetryEvent',
  'McpToolAccess',
  'McpToolAnnotations',
  'McpToolBillingCharge',
  'McpToolCallTelemetryEvent',
  'McpToolContext',
  'McpToolDefinition',
  'McpToolGuard',
  'McpToolGuardChargeDecision',
  'McpToolGuardFn',
  'McpToolGuardOptions',
  'McpToolInfo',
  'McpToolResult',
  'McpVerificationEnv',
  'McpX402MetadataConfig',
  'MemoryWorkspaceFS',
  'MemoryWorkspaceFsOptions',
  'ModelStreamChunk',
  'ModelTurnUsage',
  'MountHonoMcpEndpointsOptions',
  'MountMcpVerificationRoutesOptions',
  'MountedHonoMcpEndpoints',
  'NormalizeWorkspacePathOptions',
  'ParseAgentSkillsEnvOptions',
  'ParseMcpServersEnvOptions',
  'ParsedSkillDocument',
  'PricingSource',
  'R2WorkspaceFsOptions',
  'RESERVED_AGENT_META_KEYS',
  'RemoteAgentSkillSource',
  'RunAgentEvalOptions',
  'SUPPORTED_MCP_PROTOCOL_VERSIONS',
  'SandboxAdapter',
  'SandboxExecOptions',
  'SandboxExecResult',
  'SandboxExecStreamOptions',
  'SandboxExposePortOptions',
  'SandboxExposedPort',
  'SandboxProviderKind',
  'SandboxStdioMcpServerConfig',
  'SandboxSyncToR2Options',
  'SandboxTool',
  'SandboxUsageEvent',
  'SingletonAgentRuntime',
  'SingletonAgentRuntimeOptions',
  'SkillKvCacheLike',
  'SqlAgentSessionStoreOptions',
  'SqlWorkspaceFS',
  'SqlWorkspaceFsOptions',
  'StatefulAgent',
  'SupportedMcpProtocolVersion',
  'ToolExecuteContext',
  'ToolExecuteEmitEvent',
  'WorkspaceEditResult',
  'WorkspaceFileAssertionCheck',
  'WorkspaceFileEdit',
  'WorkspaceFileStat',
  'WorkspaceFsTool',
  'WorkspaceListOptions',
  'WorkspaceReadOptions',
  'WorkspaceReadResult',
  'WorkspaceWriteOptions',
  'agent',
  'agentEval',
  'agentSkills',
  'applyAtomicFileEdits',
  'assertSafePublicSkillUrl',
  'buildAgentSessionSchemaStatements',
  'buildMcpQuotaError',
  'buildSkillsPromptBlock',
  'buildWorkspaceFsSchemaStatement',
  'compareAgentEvals',
  'countWorkspaceLines',
  'createAgent',
  'createAgentHandlers',
  'createAgentHttpHandler',
  'createAgentLoop',
  'createAgentSkillRegistry',
  'createAgentSkillTools',
  'createAgentSseResponse',
  'createArtifactReadTool',
  'createCloudflareNativeSandboxAdapter',
  'createCloudflareSandboxAdapter',
  'createDynamicAgentCapabilities',
  'createE2BSandboxAdapter',
  'createGlamaManifestResponse',
  'createHonoMcpRoute',
  'createHostedMcpBundle',
  'createHttpSandboxAdapter',
  'createMcpAgentTools',
  'createMcpAnalyticsTelemetryHook',
  'createMcpClientsFromEnv',
  'createMcpHttpClient',
  'createMcpRegistryAuthResponse',
  'createMcpServer',
  'createMcpServerHandler',
  'createMcptryVerifyResponse',
  'createMemoryAgentSessionStore',
  'createMemoryWorkspaceFS',
  'createR2WorkspaceFS',
  'createSandboxTools',
  'createSingletonAgentRuntime',
  'createSqlAgentSessionStore',
  'createSqlWorkspaceFS',
  'createWorkspaceFsTools',
  'defineAgentEvalSuite',
  'defineAgentTool',
  'deriveActorSandboxId',
  'estimateMessageTokens',
  'estimatePromptTokens',
  'estimateSandboxExecCostUsd',
  'estimateTokens',
  'estimateToolDefinitionsTokens',
  'expectBudgetUnder',
  'expectFinalText',
  'expectNoDuplicateToolLoop',
  'expectOutputOffloaded',
  'expectPausedForApproval',
  'expectRubric',
  'expectStopReason',
  'expectToolsCalled',
  'expectToolsNotCalled',
  'expectWorkspaceFile',
  'extractBearerApiKey',
  'extractMcpApiKey',
  'isQaAgentRequest',
  'isZodSchema',
  'mcpClient',
  'mcpServer',
  'mountHonoMcpEndpoints',
  'mountMcpVerificationRoutes',
  'normalizeMcpCallToolResult',
  'normalizePublicSkillUrl',
  'normalizeSafeSkillReferencePath',
  'normalizeWorkspacePath',
  'paginateWorkspaceContent',
  'parseAgentSkillsEnv',
  'parseAgentSseStream',
  'parseMcpServersEnv',
  'parseSkillMarkdown',
  'redactEvalText',
  'redactSandboxSecrets',
  'redactSessionForGoldenCase',
  'renderGlamaManifest',
  'renderMcpRegistryAuth',
  'renderMcpServerCard',
  'renderMcptryVerify',
  'runAgentEval',
  'sandbox',
  'sandboxUsageToCostRecord',
  'skills',
  'toToolParametersJsonSchema',
  'workspaceFs',
  'wrapMcpCallToolFailure',
  'wrapMcpToolWithGuard',
  'wrapSkillInstructions',
  'zodToJsonSchema',
])

// Exact symbols moved out of root `@aisaaskit/core` (and `@aisaas/core`) into `@aisaaskit/contracts` in v0.4.0.
const V040_CORE_ROOT_MOVED_SYMBOLS = new Set<string>([
  'ALWAYS_REQUIRE_HUMAN',
  'ActionCenterClaim',
  'ActionCenterClaimSchema',
  'AgentInstanceStatus',
  'AgentInstanceStatusSchema',
  'AlwaysRequireHumanAction',
  'AuthMode',
  'AutonomyLevel',
  'AutonomyLevelSchema',
  'AutonomyPolicy',
  'AutonomyPolicySchema',
  'ChangeLogRequest',
  'ChangeLogRequestSchema',
  'CliEnvelope',
  'CliEnvelopeSchema',
  'CliError',
  'CliErrorSchema',
  'CliStatus',
  'CliStatusSchema',
  'CommandSpec',
  'ConfirmationMode',
  'ConfirmationModeSchema',
  'DEFAULT_SDK_VERSION_POLICY',
  'DurableMemory',
  'DurableMemorySchema',
  'EXIT_CODES',
  'Effect',
  'EffectSchema',
  'ExitCode',
  'FailureCategory',
  'FailureCategorySchema',
  'FindingSeverity',
  'FindingSeveritySchema',
  'FindingStatus',
  'FindingStatusSchema',
  'GlobalLockAcquire',
  'GlobalLockAcquireSchema',
  'GlobalLockKind',
  'GlobalLockKindSchema',
  'GlobalLockLease',
  'GlobalLockLeaseSchema',
  'HandoffPacket',
  'HandoffPacketSchema',
  'JsonSchema',
  'LoopId',
  'LoopIdSchema',
  'LoopLogBatch',
  'LoopLogBatchSchema',
  'LoopLogEntry',
  'LoopLogEntrySchema',
  'LoopLogOutcome',
  'LoopLogOutcomeSchema',
  'LoopPhase',
  'LoopPhaseSchema',
  'MemoryScope',
  'MemoryScopeSchema',
  'MemoryStatus',
  'MemoryStatusSchema',
  'OutputMode',
  'OutputModeSchema',
  'PackageVersionCheck',
  'PackageVersionLine',
  'PackageVersionLineSchema',
  'ParsedSemver',
  'ParsedSemverRange',
  'PipelineRunStatus',
  'PipelineRunStatusSchema',
  'PluginManifest',
  'PluginManifestSchema',
  'PolicyFeedback',
  'PolicyFeedbackSchema',
  'ReleaseRecord',
  'ReleaseRecordSchema',
  'RiskLevel',
  'RiskLevelSchema',
  'SdkAdvisory',
  'SdkAdvisorySchema',
  'SdkVersionComplianceReport',
  'SdkVersionPolicy',
  'SdkVersionPolicySchema',
  'StateEvent',
  'StateEventSchema',
  'TaskAttemptStatus',
  'TaskAttemptStatusSchema',
  'TaskStatus',
  'TaskStatusSchema',
  'Verdict',
  'VerdictSchema',
  'VersionComplianceStatus',
  'WorkOrder',
  'WorkOrderSchema',
  'WorkOrderStatus',
  'WorkOrderStatusSchema',
  'WorkOrderType',
  'WorkOrderTypeSchema',
  'compareSemver',
  'controlApiPath',
  'evaluateSdkVersionCompliance',
  'isSemverRangeStrictlyBelow',
  'parseSemver',
  'parseSemverRange',
  'projectApiPath',
  'satisfiesSemverRange',
])

// Exact symbols moved out of root `@aisaaskit/plugin-game` into `@aisaaskit/game-sdk` in v0.4.0.
const V040_PLUGIN_GAME_ROOT_MOVED_SYMBOLS = new Set<string>([
  'AdBreakConfig',
  'AdProvider',
  'AdProviderSchema',
  'AdResult',
  'AdSnippetConfig',
  'AudioContextLike',
  'BuildTarget',
  'BuildTargetSchema',
  'ChallengeTileResult',
  'CrazyGamesSdkLike',
  'DEFAULT_AD_START_DEADLINE_MS',
  'DEFAULT_INTERSTITIAL_THROTTLE_MS',
  'DistributionChannel',
  'DistributionChannelSchema',
  'GameBridge',
  'GameBridgeEnv',
  'GameBridgeOptions',
  'GameCatalog',
  'GameCatalogSchema',
  'GameDistributionSdkLike',
  'GameEngine',
  'GameEngineSchema',
  'GameOrientation',
  'GameOrientationSchema',
  'GameRegistryEntry',
  'GameRegistryEntrySchema',
  'GeneratedAdSnippet',
  'LifecycleHandlers',
  'MiniGameChannel',
  'MiniGameChannelSchema',
  'MiniGameSdkLike',
  'PlaygamaBridgeLike',
  'PokiSdkLike',
  'PolicyChannel',
  'PolicyChannelSchema',
  'RuntimeHost',
  'RuntimeHostSchema',
  'SafeAreaInsets',
  'ShareCardEmojiTheme',
  'SharePayload',
  'SpoilerFreeShareCardOptions',
  'buildSpoilerFreeShareCard',
  'createSeededRng',
  'detectRuntimeHost',
  'generateAdSnippet',
  'getUtcDateKey',
  'hashSeed',
  'isMiniGameChannel',
  'pickDistractors',
  'seededShuffle',
  'selectDailyItems',
])

const V040_PLUGIN_GAME_REMAINING_SYMBOLS = new Set<string>([
  'AdSlotTelemetry',
  'AddGameInput',
  'AddGameResult',
  'AdsAuditFinding',
  'AdsAuditInput',
  'AdsAuditReport',
  'BUILTIN_POLICY_CHANNELS',
  'BuildGameOptions',
  'BuildGameResult',
  'CHANNEL_PACK_RULES',
  'COCOS_SUCCESS_EXIT_CODES',
  'ChannelComplianceReport',
  'ChannelComplianceViolation',
  'ChannelPackRules',
  'CocosExecFn',
  'CocosIntegrityResult',
  'CocosPlatformKey',
  'GameComplianceContext',
  'GeoAsnRpmMetric',
  'GeoAsnRpmRow',
  'HumanApprovalGrant',
  'MINIGAME_MAIN_PACKAGE_BUDGET_BYTES',
  'PACK_IGNORED_DIRS',
  'PackGameInput',
  'PackGameResult',
  'PackageBudgetResult',
  'PackedFileSummary',
  'PageAdArtifact',
  'PolicyCheckReport',
  'PolicyPack',
  'PolicyPackDiff',
  'PolicyPackSchema',
  'PolicyRule',
  'PolicyRuleCategory',
  'PolicyRuleCategorySchema',
  'PolicyRuleEvaluation',
  'PolicyRuleSchema',
  'PublishDeliveryStatus',
  'PublishGameRequest',
  'PublishGameResult',
  'PublishMode',
  'RecommendationGraphReport',
  'RecordRejectionFeedbackOptions',
  'RejectionFeedbackResult',
  'SyncSitemapResult',
  'ViewportCheck',
  'WalkthroughAssertion',
  'WalkthroughEvidence',
  'WalkthroughReport',
  'WalkthroughThresholds',
  'XHS_COMPAT_SHIM',
  'auditAdsConfig',
  'buildCocosGame',
  'buildComplianceContextFromDisk',
  'buildGame',
  'buildHtml5OrPhaserGame',
  'buildPortalZipArchive',
  'checkPolicyCompliance',
  'commandSpecs',
  'detectBlurPauseMuteInSource',
  'detectOrphanGames',
  'detectTrustPagesFromDisk',
  'diffPolicyPack',
  'evaluatePackageBudget',
  'execute',
  'executeGameCommand',
  'findCocosBinary',
  'formatMb',
  'getDirectorySizeBytes',
  'injectXhsCompatShim',
  'injectXhsCompatShimInDir',
  'loadAllBuiltinPolicyPacks',
  'loadBuiltinPolicyPack',
  'loadCommandSpecs',
  'loadPluginManifest',
  'mapTargetToCocosPlatform',
  'packGameForChannel',
  'patchMiniGameProjectConfig',
  'pluginManifest',
  'publishGame',
  'recordRejectionFeedback',
  'renderStarterCoverSvg',
  'resolveGameProjectDir',
  'scaffoldGame',
  'shouldStripPortalJunkFile',
  'stripSiteShellAndExternalFonts',
  'summarizePackedFiles',
  'syncGameSitemapXml',
  'validateChannelCompliance',
  'validateGameWalkthrough',
  'verifyCocosBundleIntegrity',
])

interface RootBarrelMigrationRule {
  to: string
  pkg: V040MigratedPackageName
  movedSymbols: ReadonlySet<string>
  remainingSymbols?: ReadonlySet<string>
  renamedSymbols?: Readonly<Record<string, string>>
  flagUnreferencedNamespace?: boolean
}

const V040_ROOT_BARREL_RULES: Readonly<Record<string, RootBarrelMigrationRule>> = {
  '@aisaaskit/kit': {
    to: '@aisaaskit/agent',
    pkg: '@aisaaskit/agent',
    movedSymbols: V040_KIT_ROOT_MOVED_SYMBOLS,
    renamedSymbols: { agentSkills: 'skills' },
  },
  '@aisaas/kit': {
    to: '@aisaaskit/agent',
    pkg: '@aisaaskit/agent',
    movedSymbols: V040_KIT_ROOT_MOVED_SYMBOLS,
    renamedSymbols: { agentSkills: 'skills' },
  },
  '@aisaaskit/core': {
    to: '@aisaaskit/contracts',
    pkg: '@aisaaskit/contracts',
    movedSymbols: V040_CORE_ROOT_MOVED_SYMBOLS,
  },
  '@aisaas/core': {
    to: '@aisaaskit/contracts',
    pkg: '@aisaaskit/contracts',
    movedSymbols: V040_CORE_ROOT_MOVED_SYMBOLS,
  },
  '@aisaaskit/plugin-game': {
    to: '@aisaaskit/game-sdk',
    pkg: '@aisaaskit/game-sdk',
    movedSymbols: V040_PLUGIN_GAME_ROOT_MOVED_SYMBOLS,
    remainingSymbols: V040_PLUGIN_GAME_REMAINING_SYMBOLS,
    flagUnreferencedNamespace: true,
  },
  '@aisaas/plugin-game': {
    to: '@aisaaskit/game-sdk',
    pkg: '@aisaaskit/game-sdk',
    movedSymbols: V040_PLUGIN_GAME_ROOT_MOVED_SYMBOLS,
    remainingSymbols: V040_PLUGIN_GAME_REMAINING_SYMBOLS,
    flagUnreferencedNamespace: true,
  },
}

const V040_SCAN_ROOTS = ['server', 'worker', 'web', 'src', 'shared', 'tests', 'scripts'] as const
const V040_SCAN_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.cjs',
  '.astro',
])
const V040_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.astro',
  '.wrangler',
  '.next',
  'build',
  'coverage',
])

export interface V040BreakingImportMatch {
  file: string
  line: number
  from: string
  to: string
  required_package: V040MigratedPackageName
  symbols?: string[]
}

export interface V040BreakingImportsScanResult {
  has_breaking_imports: boolean
  affected_files: string[]
  rewrites: V040BreakingImportMatch[]
  required_packages: V040MigratedPackageName[]
  packages_to_add: V040MigratedPackageName[]
}

export interface PlannedTextEdit {
  start: number
  end: number
  replacement: string
  match: V040BreakingImportMatch
}

const LEXER_REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'of',
  'yield',
  'await',
  'else',
  'do',
  'default',
  'export',
])
const LEXER_CONTROL_FLOW_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const LEXER_REGEX_FLAG_CHARS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'])

function lexerIsIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function lexerIsIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return lexerIsIdentStart(ch) || (c >= 48 && c <= 57)
}

function lexerTryReadRegexLiteral(content: string, start: number): number {
  let j = start + 1
  let inCharClass = false
  while (j < content.length) {
    const c = content[j]!
    if (c === '\n' || c === '\r') return -1
    if (c === '\\') {
      if (j + 1 >= content.length) return -1
      const escaped = content[j + 1]!
      if (escaped === '\n' || escaped === '\r') return -1
      j += 2
      continue
    }
    if (c === '[') {
      inCharClass = true
      j++
      continue
    }
    if (c === ']') {
      inCharClass = false
      j++
      continue
    }
    if (c === '/' && !inCharClass) {
      if (content[j + 1] === '*') return -1
      if (content[j + 1] === '/' && content[j + 2] !== '/' && content[j + 2] !== '*') {
        return -1
      }
      let end = j + 1
      const seenFlags = new Set<string>()
      while (end < content.length && lexerIsIdentPart(content[end]!)) {
        const flag = content[end]!
        if (!LEXER_REGEX_FLAG_CHARS.has(flag) || seenFlags.has(flag)) return -1
        seenFlags.add(flag)
        end++
      }
      return end
    }
    j++
  }
  return -1
}

/**
 * Regex-literal-, template-, string-, and HTML-comment-aware lexer that produces:
 * - `masked`: exact 1:1 character-offset mirror of `source` where comments are replaced with spaces
 *   (preserving `\n` and `\r`), so multiline/comment-interleaved imports match cleanly with exact source offsets.
 * - `nonCodeSpans`: spans of string literals, template chunks, and regex literals so imports inside
 *   strings/templates/regexes are ignored.
 */
function maskCommentsAndCollectSpans(
  source: string,
  opts?: { stripHtmlComments?: boolean },
): { masked: string; nonCodeSpans: Array<[number, number]> } {
  const stripHtml = Boolean(opts?.stripHtmlComments)
  const chars = source.split('')
  const nonCodeSpans: Array<[number, number]> = []
  let i = 0
  let quote: "'" | '"' | null = null
  let quoteStart = 0
  let inTemplate = false
  let templateStart = 0
  const templateBraceStack: number[] = []
  let canStartRegex = true
  let afterDot = false
  let lastControlKeyword: string | null = null
  const parenStack: boolean[] = []

  const blankRange = (start: number, end: number) => {
    for (let k = start; k < end; k += 1) {
      if (chars[k] !== '\n' && chars[k] !== '\r') {
        chars[k] = ' '
      }
    }
  }

  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]

    if (quote) {
      if (ch === '\\' && next !== undefined) {
        if (next === '\r' && source[i + 2] === '\n') {
          i += 3
          continue
        }
        i += 2
        continue
      }
      if (ch === '\n' || ch === '\r') {
        nonCodeSpans.push([quoteStart, i])
        quote = null
        canStartRegex = true
        afterDot = false
        i += 1
        continue
      }
      if (ch === quote) {
        nonCodeSpans.push([quoteStart, i + 1])
        quote = null
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i += 1
      continue
    }

    if (inTemplate) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === '$' && next === '{') {
        nonCodeSpans.push([templateStart, i + 2])
        inTemplate = false
        templateBraceStack.push(0)
        canStartRegex = true
        afterDot = false
        lastControlKeyword = null
        i += 2
        continue
      }
      if (ch === '`') {
        nonCodeSpans.push([templateStart, i + 1])
        inTemplate = false
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < source.length && source[i] !== '\n') i += 1
      blankRange(start, i)
      continue
    }

    if (ch === '/' && next === '*') {
      const start = i
      let sawNewline = false
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') sawNewline = true
        i += 1
      }
      if (i < source.length) i += 2
      blankRange(start, i)
      if (sawNewline) {
        canStartRegex = true
        afterDot = false
      }
      continue
    }

    if (
      stripHtml &&
      ch === '<' &&
      next === '!' &&
      source[i + 2] === '-' &&
      source[i + 3] === '-'
    ) {
      const start = i
      let sawNewline = false
      i += 4
      while (
        i < source.length &&
        !(source[i] === '-' && source[i + 1] === '-' && source[i + 2] === '>')
      ) {
        if (source[i] === '\n') sawNewline = true
        i += 1
      }
      if (i < source.length) i += 3
      blankRange(start, i)
      if (sawNewline) {
        canStartRegex = true
        afterDot = false
      }
      continue
    }

    if (ch === '/' && canStartRegex) {
      const regexEnd = lexerTryReadRegexLiteral(source, i)
      if (regexEnd !== -1) {
        nonCodeSpans.push([i, regexEnd])
        i = regexEnd
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
        continue
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      quoteStart = i
      i += 1
      continue
    }

    if (ch === '`') {
      inTemplate = true
      templateStart = i
      i += 1
      continue
    }

    if (ch === '\n' || ch === '\r') {
      canStartRegex = true
      afterDot = false
      i += 1
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      i += 1
      continue
    }

    if (ch === '=' && next === '>') {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if (ch === '.' && next === '.' && source[i + 2] === '.') {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 3
      continue
    }

    if (
      ch === '?' &&
      next === '.' &&
      !(source[i + 2] !== undefined && source[i + 2]! >= '0' && source[i + 2]! <= '9')
    ) {
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      i += 2
      continue
    }

    if (lexerIsIdentStart(ch)) {
      let end = i + 1
      while (end < source.length && lexerIsIdentPart(source[end]!)) end += 1
      const word = source.slice(i, end)
      i = end
      if (!afterDot && LEXER_REGEX_PREFIX_KEYWORDS.has(word)) {
        canStartRegex = true
        lastControlKeyword = null
      } else if (!afterDot && LEXER_CONTROL_FLOW_KEYWORDS.has(word)) {
        canStartRegex = false
        lastControlKeyword = word
      } else {
        canStartRegex = false
        lastControlKeyword = null
      }
      afterDot = false
      continue
    }

    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < source.length && lexerIsIdentPart(source[end]!)) end += 1
      i = end
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      continue
    }

    if (ch === '(') {
      parenStack.push(lastControlKeyword !== null)
      lastControlKeyword = null
      canStartRegex = true
      afterDot = false
      i += 1
      continue
    }

    if (ch === ')') {
      const isControl = parenStack.pop() ?? false
      lastControlKeyword = null
      canStartRegex = isControl
      afterDot = false
      i += 1
      continue
    }

    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! + 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 1
      continue
    }

    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          inTemplate = true
          templateStart = i
          i += 1
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! - 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 1
      continue
    }

    if (ch === '[') {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 1
      continue
    }

    if (ch === ']') {
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      i += 1
      continue
    }

    if (ch === '.') {
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      i += 1
      continue
    }

    if (
      ch === ',' ||
      ch === ';' ||
      ch === ':' ||
      ch === '=' ||
      ch === '!' ||
      ch === '&' ||
      ch === '|' ||
      ch === '?' ||
      ch === '~' ||
      ch === '^' ||
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '%' ||
      ch === '/'
    ) {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 1
      continue
    }

    canStartRegex = false
    afterDot = false
    lastControlKeyword = null
    i += 1
  }

  if (quote) nonCodeSpans.push([quoteStart, source.length])
  if (inTemplate) nonCodeSpans.push([templateStart, source.length])
  return { masked: chars.join(''), nonCodeSpans }
}

function isOffsetInsideSpans(offset: number, spans: ReadonlyArray<[number, number]>): boolean {
  for (const [start, end] of spans) {
    if (offset < start) return false
    if (offset >= start && offset < end) return true
  }
  return false
}

function isPrecededByDot(masked: string, offset: number): boolean {
  let j = offset - 1
  while (j >= 0 && /\s/.test(masked[j]!)) j -= 1
  return j >= 0 && masked[j] === '.'
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1
  }
  return line
}

function collectNamespaceMemberAccesses(
  masked: string,
  alias: string,
  nonCodeSpans: ReadonlyArray<[number, number]>,
  excludeStart: number,
  excludeEnd: number,
): string[] {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}\\s*(?:\\?\\.)?\\.\\s*([A-Za-z_$][\\w$]*)`, 'g')
  const props = new Set<string>()
  for (const m of masked.matchAll(re)) {
    const idx = m.index ?? -1
    if (idx < 0) continue
    if (idx >= excludeStart && idx < excludeEnd) continue
    if (isOffsetInsideSpans(idx, nonCodeSpans) || isPrecededByDot(masked, idx)) continue
    if (m[1]) props.add(m[1])
  }
  return Array.from(props).sort()
}

function planNamedImportSplitEdit(params: {
  source: string
  relPath: string
  matchIndex: number
  fullMatchLength: number
  specStart: number
  specEnd: number
  keyword: string
  stmtType: string | undefined
  clause: string
  quote: string
  specifier: string
  semi: string
  targetSpecifier: string
  requiredPackage: V040MigratedPackageName
  movedSymbolsSet: ReadonlySet<string>
  renamedSymbols?: Readonly<Record<string, string>>
}): PlannedTextEdit | null {
  const {
    source,
    relPath,
    matchIndex,
    fullMatchLength,
    specStart,
    specEnd,
    keyword,
    stmtType,
    clause,
    quote,
    specifier,
    semi,
    targetSpecifier,
    requiredPackage,
    movedSymbolsSet,
    renamedSymbols,
  } = params

  const braceMatch = /\{([\s\S]*)\}/.exec(clause)
  if (!braceMatch) return null
  const cleanedItems = braceMatch[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const movedSpecs: string[] = []
  const movedSymbols: string[] = []
  const keptSpecs: string[] = []
  let hasRenamedSymbol = false

  for (const item of cleanedItems) {
    const specParts = /^(?:(type)\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(item)
    const typeMod = specParts?.[1]
    const symbolName = specParts?.[2]
    const aliasName = specParts?.[3]
    if (symbolName && movedSymbolsSet.has(symbolName)) {
      const renamedTarget = renamedSymbols?.[symbolName]
      if (renamedTarget) {
        hasRenamedSymbol = true
        const localName = aliasName ?? symbolName
        const typePrefix = typeMod ? 'type ' : ''
        movedSpecs.push(`${typePrefix}${renamedTarget} as ${localName}`)
      } else {
        movedSpecs.push(item)
      }
      movedSymbols.push(symbolName)
    } else {
      keptSpecs.push(item)
    }
  }

  if (movedSpecs.length === 0) return null

  const defaultBeforeBrace = clause.slice(0, braceMatch.index).trim().replace(/,\s*$/, '')
  const typePrefix = stmtType ? ' type' : ''
  if (keptSpecs.length === 0 && !defaultBeforeBrace) {
    if (!hasRenamedSymbol) {
      return {
        start: specStart,
        end: specEnd,
        replacement: targetSpecifier,
        match: {
          file: relPath,
          line: lineNumberAt(source, matchIndex),
          from: specifier,
          to: targetSpecifier,
          required_package: requiredPackage,
          symbols: movedSymbols,
        },
      }
    }
    return {
      start: matchIndex,
      end: matchIndex + fullMatchLength,
      replacement: `${keyword}${typePrefix} { ${movedSpecs.join(', ')} } from ${quote}${targetSpecifier}${quote}${semi}`,
      match: {
        file: relPath,
        line: lineNumberAt(source, matchIndex),
        from: specifier,
        to: targetSpecifier,
        required_package: requiredPackage,
        symbols: movedSymbols,
      },
    }
  }

  const lineStart = source.lastIndexOf('\n', matchIndex) + 1
  const indentMatch = /^[ \t]*/.exec(source.slice(lineStart, matchIndex))
  const indent = indentMatch ? indentMatch[0] : ''
  const movedLine = `${keyword}${typePrefix} { ${movedSpecs.join(', ')} } from ${quote}${targetSpecifier}${quote}${semi}`
  const keptClause =
    defaultBeforeBrace && keptSpecs.length > 0
      ? `${defaultBeforeBrace}, { ${keptSpecs.join(', ')} }`
      : defaultBeforeBrace
        ? defaultBeforeBrace
        : `{ ${keptSpecs.join(', ')} }`
  const keptLine = `${indent}${keyword}${typePrefix} ${keptClause} from ${quote}${specifier}${quote}${semi}`
  return {
    start: matchIndex,
    end: matchIndex + fullMatchLength,
    replacement: `${movedLine}\n${keptLine}`,
    match: {
      file: relPath,
      line: lineNumberAt(source, matchIndex),
      from: specifier,
      to: targetSpecifier,
      required_package: requiredPackage,
      symbols: movedSymbols,
    },
  }
}

function planFileV040Rewrites(source: string, relPath: string): PlannedTextEdit[] {
  const { masked, nonCodeSpans } = maskCommentsAndCollectSpans(source, {
    stripHtmlComments: extname(relPath) === '.astro',
  })
  const edits: PlannedTextEdit[] = []

  // 1. Static `import ... from '...'` and `export ... from '...'` (supports multiline & inline comments)
  const staticFromRe =
    /\b(import|export)(?:\s+(type))?\s+(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s*(['"])([^'"\r\n]+)\4([ \t]*;)?/g
  for (const m of masked.matchAll(staticFromRe)) {
    const matchIndex = m.index ?? -1
    if (
      matchIndex < 0 ||
      isOffsetInsideSpans(matchIndex, nonCodeSpans) ||
      isPrecededByDot(masked, matchIndex)
    ) {
      continue
    }
    const fullMatch = m[0]
    const keyword = m[1]!
    const stmtType = m[2]
    const clause = m[3]!
    const quote = m[4]!
    const specifier = m[5]!
    const semi = m[6] ?? ''

    const quotedSpec = `${quote}${specifier}${quote}`
    const specOffsetInMatch = fullMatch.lastIndexOf(quotedSpec)
    if (specOffsetInMatch < 0) continue
    const specStart = matchIndex + specOffsetInMatch + 1
    const specEnd = specStart + specifier.length

    const exactRule = V040_EXACT_SUBPATH_REWRITES[specifier]
    if (exactRule) {
      edits.push({
        start: specStart,
        end: specEnd,
        replacement: exactRule.to,
        match: {
          file: relPath,
          line: lineNumberAt(source, matchIndex),
          from: specifier,
          to: exactRule.to,
          required_package: exactRule.pkg,
        },
      })
      continue
    }

    if (V040_GAME_SDK_ADS_SPECIFIERS.has(specifier)) {
      if (clause.includes('{')) {
        const splitEdit = planNamedImportSplitEdit({
          source,
          relPath,
          matchIndex,
          fullMatchLength: fullMatch.length,
          specStart,
          specEnd,
          keyword,
          stmtType,
          clause,
          quote,
          specifier,
          semi,
          targetSpecifier: V040_GAME_SDK_ADS_TARGET,
          requiredPackage: '@aisaaskit/game-sdk',
          movedSymbolsSet: V040_GAME_SDK_ADS_SYMBOLS,
        })
        if (splitEdit) edits.push(splitEdit)
        continue
      }

      // Non-named `@aisaaskit/plugin-game/ads` import (`import * as`, `export *`, etc.)
      const nsAliasMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause.trim())
      let accessedMoved: string[] = []
      let accessedPluginOnly: string[] = []
      if (nsAliasMatch) {
        const accessed = collectNamespaceMemberAccesses(
          masked,
          nsAliasMatch[1]!,
          nonCodeSpans,
          matchIndex,
          matchIndex + fullMatch.length,
        )
        accessedMoved = accessed.filter((sym) => V040_GAME_SDK_ADS_SYMBOLS.has(sym))
        accessedPluginOnly = accessed.filter((sym) => !V040_GAME_SDK_ADS_SYMBOLS.has(sym))
      }
      if (nsAliasMatch && accessedMoved.length === 0 && accessedPluginOnly.length > 0) {
        continue
      }
      edits.push({
        start: specStart,
        end: specEnd,
        replacement:
          accessedPluginOnly.length > 0 && accessedMoved.length > 0
            ? specifier
            : V040_GAME_SDK_ADS_TARGET,
        match: {
          file: relPath,
          line: lineNumberAt(source, matchIndex),
          from: specifier,
          to: V040_GAME_SDK_ADS_TARGET,
          required_package: '@aisaaskit/game-sdk',
          ...(accessedMoved.length > 0 ? { symbols: accessedMoved } : {}),
        },
      })
      continue
    }

    const rootRule = V040_ROOT_BARREL_RULES[specifier]
    if (rootRule) {
      if (clause.includes('{')) {
        const splitEdit = planNamedImportSplitEdit({
          source,
          relPath,
          matchIndex,
          fullMatchLength: fullMatch.length,
          specStart,
          specEnd,
          keyword,
          stmtType,
          clause,
          quote,
          specifier,
          semi,
          targetSpecifier: rootRule.to,
          requiredPackage: rootRule.pkg,
          movedSymbolsSet: rootRule.movedSymbols,
          renamedSymbols: rootRule.renamedSymbols,
        })
        if (splitEdit) edits.push(splitEdit)
        continue
      }

      const trimmedClause = clause.trim()
      const nsAliasMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmedClause)
      if (nsAliasMatch) {
        const accessed = collectNamespaceMemberAccesses(
          masked,
          nsAliasMatch[1]!,
          nonCodeSpans,
          matchIndex,
          matchIndex + fullMatch.length,
        )
        const accessedMoved = accessed.filter((sym) => rootRule.movedSymbols.has(sym))
        const accessedKept = accessed.filter((sym) =>
          rootRule.remainingSymbols
            ? rootRule.remainingSymbols.has(sym)
            : !rootRule.movedSymbols.has(sym),
        )
        const shouldFlag =
          accessedMoved.length > 0 ||
          (Boolean(rootRule.flagUnreferencedNamespace) && accessedKept.length === 0)
        if (!shouldFlag) continue

        const hasRenamed = accessedMoved.some((sym) => Boolean(rootRule.renamedSymbols?.[sym]))
        const canRewriteSpecifier = accessedKept.length === 0 && !hasRenamed
        edits.push({
          start: specStart,
          end: specEnd,
          replacement: canRewriteSpecifier ? rootRule.to : specifier,
          match: {
            file: relPath,
            line: lineNumberAt(source, matchIndex),
            from: specifier,
            to: rootRule.to,
            required_package: rootRule.pkg,
            ...(accessedMoved.length > 0 ? { symbols: accessedMoved } : {}),
          },
        })
        continue
      }

      if (trimmedClause === '*' && rootRule.flagUnreferencedNamespace) {
        edits.push({
          start: specStart,
          end: specEnd,
          replacement: rootRule.to,
          match: {
            file: relPath,
            line: lineNumberAt(source, matchIndex),
            from: specifier,
            to: rootRule.to,
            required_package: rootRule.pkg,
          },
        })
      }
    }
  }

  // 2. Side-effect `import '...'`
  const sideEffectRe = /(?:^|[;\n])([ \t]*)(import)\s*(['"])([^'"\r\n]+)\3/g
  for (const m of masked.matchAll(sideEffectRe)) {
    const rawIndex = m.index ?? -1
    if (rawIndex < 0) continue
    const kwOffset = rawIndex + m[0].indexOf('import')
    if (isOffsetInsideSpans(kwOffset, nonCodeSpans) || isPrecededByDot(masked, kwOffset)) continue
    const quote = m[3]!
    const specifier = m[4]!
    const exactRule = V040_EXACT_SUBPATH_REWRITES[specifier]
    if (!exactRule) continue
    const quotedSpec = `${quote}${specifier}${quote}`
    const specOffsetInMatch = m[0].lastIndexOf(quotedSpec)
    if (specOffsetInMatch < 0) continue
    const specStart = rawIndex + specOffsetInMatch + 1
    const specEnd = specStart + specifier.length
    edits.push({
      start: specStart,
      end: specEnd,
      replacement: exactRule.to,
      match: {
        file: relPath,
        line: lineNumberAt(source, kwOffset),
        from: specifier,
        to: exactRule.to,
        required_package: exactRule.pkg,
      },
    })
  }

  // 3. Dynamic `import('...')` and `require('...')` (supports multiline & inline block comments)
  const dynamicOrRequireRe =
    /\b(?:import|require)\s*\(\s*(['"])([^'"\r\n]+)\1\s*(?:,\s*\{[^)]*\}\s*)?\)/g
  for (const m of masked.matchAll(dynamicOrRequireRe)) {
    const matchIndex = m.index ?? -1
    if (
      matchIndex < 0 ||
      isOffsetInsideSpans(matchIndex, nonCodeSpans) ||
      isPrecededByDot(masked, matchIndex)
    ) {
      continue
    }
    const quote = m[1]!
    const specifier = m[2]!
    const exactRule =
      V040_EXACT_SUBPATH_REWRITES[specifier] ??
      (V040_GAME_SDK_ADS_SPECIFIERS.has(specifier)
        ? { to: V040_GAME_SDK_ADS_TARGET, pkg: '@aisaaskit/game-sdk' as const }
        : undefined)
    if (!exactRule) continue
    const quotedSpec = `${quote}${specifier}${quote}`
    const specOffsetInMatch = m[0].lastIndexOf(quotedSpec)
    if (specOffsetInMatch < 0) continue
    const specStart = matchIndex + specOffsetInMatch + 1
    const specEnd = specStart + specifier.length
    edits.push({
      start: specStart,
      end: specEnd,
      replacement: exactRule.to,
      match: {
        file: relPath,
        line: lineNumberAt(source, matchIndex),
        from: specifier,
        to: exactRule.to,
        required_package: exactRule.pkg,
      },
    })
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end)
  const deduped: PlannedTextEdit[] = []
  let lastEnd = -1
  for (const edit of edits) {
    if (edit.start < lastEnd) continue
    deduped.push(edit)
    lastEnd = edit.end
  }
  return deduped
}

function collectV040SourceFiles(projectDir: string): Array<{ absPath: string; relPath: string }> {
  const seen = new Set<string>()
  const files: Array<{ absPath: string; relPath: string }> = []

  const addFile = (full: string): void => {
    const resolvedFull = resolve(full)
    if (seen.has(resolvedFull)) return
    seen.add(resolvedFull)
    files.push({
      absPath: resolvedFull,
      relPath: relative(projectDir, resolvedFull).split('\\').join('/'),
    })
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 10 || !existsSync(dir)) return
    let entries: string[]
    try {
      entries = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (V040_IGNORED_DIRS.has(entry)) continue
        walk(full, depth + 1)
      } else if (st.isFile() && V040_SCAN_EXTENSIONS.has(extname(entry)) && st.size < 1_048_576) {
        addFile(full)
      }
    }
  }

  // Scan top-level source files directly in projectDir (e.g., index.ts, worker.ts, server.ts, *.astro)
  try {
    for (const entry of readdirSync(projectDir).sort()) {
      if (V040_IGNORED_DIRS.has(entry)) continue
      const full = join(projectDir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isFile() && V040_SCAN_EXTENSIONS.has(extname(entry)) && st.size < 1_048_576) {
        addFile(full)
      }
    }
  } catch {
    // ignore unreadable projectDir
  }

  for (const root of V040_SCAN_ROOTS) {
    walk(resolve(projectDir, root), 0)
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return files
}

export function scanV040BreakingImportsInternal(projectDir: string): {
  result: V040BreakingImportsScanResult
  fileEdits: Array<{ absPath: string; relPath: string; source: string; edits: PlannedTextEdit[] }>
} {
  const files = collectV040SourceFiles(projectDir)
  const rewrites: V040BreakingImportMatch[] = []
  const affectedFiles: string[] = []
  const requiredPkgsSet = new Set<V040MigratedPackageName>()
  const fileEdits: Array<{
    absPath: string
    relPath: string
    source: string
    edits: PlannedTextEdit[]
  }> = []

  for (const file of files) {
    let source: string
    try {
      source = readFileSync(file.absPath, 'utf8')
    } catch {
      continue
    }
    const edits = planFileV040Rewrites(source, file.relPath)
    if (edits.length === 0) continue
    affectedFiles.push(file.relPath)
    fileEdits.push({ absPath: file.absPath, relPath: file.relPath, source, edits })
    for (const edit of edits) {
      rewrites.push(edit.match)
      requiredPkgsSet.add(edit.match.required_package)
    }
  }

  const requiredPackages = Array.from(requiredPkgsSet).sort()
  const declaredPkgs = new Set<string>()
  const pkgPath = resolve(projectDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      for (const k of Object.keys(pkg.dependencies ?? {})) declaredPkgs.add(k)
      for (const k of Object.keys(pkg.devDependencies ?? {})) declaredPkgs.add(k)
    } catch {
      // ignore invalid package.json
    }
  }
  const packagesToAdd = requiredPackages.filter((pkg) => !declaredPkgs.has(pkg))

  return {
    result: {
      has_breaking_imports: rewrites.length > 0,
      affected_files: affectedFiles,
      rewrites,
      required_packages: requiredPackages,
      packages_to_add: packagesToAdd,
    },
    fileEdits,
  }
}

export function scanV040BreakingImports(dir: string): V040BreakingImportsScanResult {
  return scanV040BreakingImportsInternal(resolve(dir)).result
}

export function applyPlannedEditsToSource(source: string, edits: readonly PlannedTextEdit[]): string {
  let next = source
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i]!
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end)
  }
  return next
}

export function isPreV040SemverSpec(raw: string | null | undefined): boolean {
  if (!raw) return false
  return isSemverRangeStrictlyBelow(raw, '0.4.0-0')
}

