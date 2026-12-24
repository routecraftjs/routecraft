// Side-effect import: augments `CraftConfig` with first-class `llm`, `mcp`,
// `embedding`, and `agent` keys, and registers the corresponding config
// appliers so those keys produce plugins on context startup.
import "./config.ts";

// Side-effect import: declares and registers this package's AI#### error
// codes in the core error registry (declaration merge + runtime metadata).
import "./errors.ts";
export type {
  McpRemoteCall,
  McpRemoteCallRefusal,
  McpRemoteCallSettlement,
  McpToolMount,
  McpToolProvenance,
} from "./errors.ts";

// Side-effect import: registers the `skills` and `agents` project
// discoverers so `craft start` can give those folders meaning without
// the CLI depending on this package.
import "./project.ts";

// Cross-instance identity (Symbol.for) for MCP adapters
export { BRAND, isMcpAdapter } from "./brand.ts";

// The editor seam: the protocol mount, and the one adapter a route uses to
// reach the person on the other end of it.
export {
  acpPlugin,
  ACP_AGENT_HEADER,
  ACP_ROUTE_PREFIX,
  CONFIG_MODEL,
  CONFIG_REASONING,
} from "./acp/index.ts";
export type { AcpPluginOptions } from "./acp/index.ts";
export {
  AGENT_SURFACE_HEADER,
  hasSurface,
  surface,
  SurfaceDisconnected,
  SURFACES,
} from "./surface/index.ts";
export type {
  AgentSurfaceConnection,
  AgentSurfaceKind,
  AgentSurfaceRef,
  SurfaceState,
  SurfaceMethod,
  SurfaceRequest,
  SurfaceRequestParams,
  SurfaceRequestResponses,
  SurfaceSession,
  SurfaceUpdate,
} from "./surface/index.ts";

// Type registries for compile-time safety
export type {
  LlmProviderRegistry,
  McpServerRegistry,
  RegisteredLlmModelId,
  RegisteredMcpServer,
  RegisteredMcpShorthand,
} from "./registry.ts";

// LLM adapter and plugin
export {
  isContextOverflow,
  llm,
  LlmEnricherAdapter,
  llmPlugin,
  ModelCallStopCause,
  LLM,
  type LlmService,
} from "./llm/index.ts";
export type {
  CustomLanguageModel,
  LlmAnthropicProviderOptions,
  LlmCustomProviderOptions,
  LlmGeminiProviderOptions,
  LlmLmStudioProviderOptions,
  LlmModelConfig,
  LlmModelConfigAnthropic,
  LlmModelConfigCustom,
  LlmModelConfigGemini,
  LlmModelConfigLmStudio,
  LlmModelConfigOllama,
  LlmModelConfigOpenAI,
  LlmModelConfigOpenRouter,
  LlmModelId,
  LlmOllamaProviderOptions,
  LlmOpenAIProviderOptions,
  LlmOpenRouterProviderOptions,
  LlmOptions,
  LlmFilePart,
  LlmImagePart,
  LlmPluginOptions,
  LlmPluginProviders,
  LlmPromptPart,
  LlmPromptSource,
  LlmProviderType,
  LlmRawProviderOptions,
  LlmReasoningEffort,
  LlmResult,
  LlmSamplingOptions,
  LlmTextPart,
  LlmToolCallSummary,
  LlmUsage,
  LlmUserPromptSource,
  BeforeModelCall,
  ModelCall,
  ModelCallStop,
  ModelText,
  ModelCallCost,
  PendingModelCall,
} from "./llm/index.ts";

// Auth primitives re-exported from core for convenience.
// Canonical location: @routecraft/routecraft
export {
  jwt,
  jwks,
  type ClaimMappers,
  type JwtAudience,
  type JwtAuthOptions,
  type JwtHmacOptions,
  type JwtRsaOptions,
  type JwksOptions,
  type OAuthPrincipal,
  type OAuthTokenVerifier,
  type OAuthValidatorAuthOptions,
  type Principal,
  type TokenVerifier,
  type ValidatorAuthOptions,
} from "@routecraft/routecraft";

// MCP DSL, adapter, and types
export {
  defaultArgs,
  mcp,
  oauth,
  connect,
  callerToken,
  consentUrlOf,
  sameEmail,
  fixedBrowserIdentity,
  MCP_BROWSER_IDENTITY,
  MCP_STEP_UP,
  type McpStepUp,
  type McpBrowserIdentity,
  type McpBrowserPerson,
  type McpCallerTokenAnswer,
  type McpCallerTokenAuth,
  type McpCallerTokenSource,
  type McpConnectionParty,
  type McpConnectionRow,
  type McpConnectionSource,
  type McpConnectStatus,
  type McpConnectView,
  type McpScopeChoice,
  type McpSignInChoice,
  type McpAccountRule,
  type McpConnectApprover,
  type McpConnectAuth,
  type McpConnectOptions,
  type McpConnectOwner,
  type McpConnectSharedOptions,
  type McpKeyConnectOptions,
  type McpOAuthConnectOptions,
  type McpScopeOption,
  type McpUpstreamAccount,
  McpHeadersKeys,
  mcpPlugin,
  remoteErrorTextOf,
  McpServer,
  McpToolRegistry,
  MCP,
  validateWithSchema,
  type McpClientConfig,
  type McpLocalToolEntry,
  type McpService,
  type McpCallerGrant,
  type McpCallerGrants,
  type McpCaller,
  type McpConnection,
  type McpToolRequest,
  type McpOptions,
  type McpPluginOptions,
  type McpProxyRegistration,
  type McpRawToolResult,
  type McpResourceOptions,
  type McpServerOptions,
  type McpProxiedToolInfo,
  type McpDerivedSchemas,
  type McpProxySchemas,
  type McpProxyExclude,
  type McpProxyOptionsFor,
  type McpStarProxyOptions,
  type McpExactProxyOptions,
  type McpToolSourceOptions,
  type McpPins,
  type McpToolClass,
  type McpStdioToolCaller,
  type McpRemoteResource,
  type McpRemoteView,
  type McpTool,
  type McpToolAnnotations,
  type McpInput,
  type McpOutput,
  type McpIcon,
  type McpUiCsp,
  type McpToolVisibility,
  type McpUiOptions,
  type McpToolRegistryEntry,
  type McpToolResult,
  type OAuthFactoryOptions,
  type OAuthVerifier,
  type UserinfoFn,
  type UserinfoOption,
} from "./mcp/index.ts";
export type {
  McpClientAuthOptions,
  McpClientOptions,
  McpClientServerConfig,
  McpClientStdioConfig,
  McpClientTokenProvider,
  McpHttpAuthOptions,
} from "./mcp/types.ts";
export type {
  McpArgsExtractor,
  McpClientHttpConfig,
  McpHeldTool,
  McpLockedTool,
  McpLockfile,
  McpMessage,
  McpPinnedDefinition,
  McpPinRules,
  McpPinTransition,
} from "./mcp/index.ts";

// Agent destination, plugin, and types. For inline use, identity and
// description come from the enclosing route (`.id()`, `.description()`).
// For by-name use, register agents via `agentPlugin({ agents: { name: {...} } })`.
export {
  agent,
  AGENTS,
  AgentCancellationCause,
  AgentEnricherAdapter,
  agentPlugin,
  agents,
  assertResumableThread,
  replaceDeferredThread,
  DeferError,
  // Where agent sessions live: the config key's plugin form, the two
  // shipped backends, and the contract for a backend of your own.
  DEFAULT_SESSION_DB_PATH,
  MemorySessionStore,
  SESSION_STORE,
  SESSION_STORE_ENV,
  SqliteSessionStore,
  sessionsPlugin,
} from "./agent/index.ts";
export type {
  AgentContribution,
  AgentDefaultOptions,
  AgentRegistry,
  AgentByNameOverrides,
  AgentDelta,
  AgentInboxMessage,
  AgentMarkdownOverride,
  AgentDeltaListener,
  AgentOptions,
  AgentPluginOptions,
  AgentPrincipalRenderer,
  AgentRegisteredOptions,
  AgentResult,
  AgentSessionKey,
  AgentSessionOutcome,
  AgentSessionOverrides,
  AgentSessionScope,
  AgentSessionsConfig,
  AgentInterruptSource,
  AgentSessionSource,
  AgentSessionSummary,
  AgentBackgroundCall,
  ReidentifyHook,
  ResolvedSessionStore,
  SessionCasResult,
  SessionStore,
  SessionStoreConfig,
  StoredSession,
  AgentStepState,
  AgentStream,
  AgentDeferOptions,
  AgentDeferSentinel,
  AgentToolCallSummary,
  AgentUserPromptSource,
  ThreadMessage,
} from "./agent/index.ts";

// Fn primitive: ad-hoc in-process functions registered via
// `agentPlugin({ functions: { id: fn({...}) } })`. Consumed exclusively by
// the agent tool loop (follow-up story); not directly invocable from
// user code. For tests, use `testFn` from `@routecraft/testing`.
export { fn } from "./fn/index.ts";
export type {
  FnDefinition,
  FnHandlerContext,
  FnOptions,
  FnRegistry,
  FnSessionView,
  FnDeferralView,
  ReadonlyPrincipal,
  RegisteredFnId,
} from "./fn/index.ts";

// Tool builders: wrap registered routes as fn-shaped entries usable
// from `agentPlugin({ functions: { ... } })`, plus the `tools([...])`
// selector consumed by the agent runtime. MCP tools are referenced via
// the `MCP(server:tool)` / `mcp__server__tool` grammar inside
// `tools(...)`.
export {
  AgentHeadersKeys,
  directTool,
  tools,
  type AgentToolDescriptor,
  type AgentToolPolicy,
  type AgentToolPolicyContext,
  type AgentToolPolicyKind,
  type AgentToolPolicySource,
  type AgentToolRule,
  type AgentToolSource,
  type LazyFn,
  type LazyFnKind,
  type FnEntry,
  type RegisteredFn,
  type ResolvedTool,
  type BackgroundToolHandle,
  type ToolBuilderOverrides,
  type ToolGuard,
  type ToolSelection,
  type ToolsBuilder,
  type ToolsCatalog,
  type ToolName,
  type ToolsItem,
} from "./agent/tools/index.ts";

// Block primitive: unified system-context contribution (skills, memory,
// identity, instructions). Inject mode concatenates content into the
// system prompt; progressive mode surfaces blocks as on-demand loader
// tools. `skills` loads markdown skills as blocks.
export {
  fromFile,
  skills,
  type AgentBlockLoadSummary,
  type BlockBody,
  type BlockClient,
  type BlockContext,
  type BlockLifetime,
  type BlockMode,
  type BlockResolver,
  type Blocks,
  type SkillsOptions,
} from "./block/index.ts";

// Embedding adapter and plugin
export {
  embedding,
  EmbeddingEnricherAdapter,
  embeddingPlugin,
  disposeEmbeddingPipelineCache,
  EMBEDDING,
  type EmbeddingService,
} from "./embedding/index.ts";
export type {
  EmbeddingModelConfig,
  EmbeddingModelConfigHuggingFace,
  EmbeddingModelConfigOllama,
  EmbeddingModelConfigOpenAI,
  EmbeddingModelId,
  EmbeddingOptions,
  EmbeddingPluginOptions,
  EmbeddingPluginProviders,
  EmbeddingProviderType,
  EmbeddingResult,
} from "./embedding/index.ts";
