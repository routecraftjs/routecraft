export { jwt } from "./auth/jwt.ts";
export type {
  JwtAuthOptions,
  JwtHmacOptions,
  JwtRsaOptions,
} from "./auth/jwt.ts";
export { jwks } from "./auth/jwks.ts";
export type { JwksOptions } from "./auth/jwks.ts";
export {
  authorize,
  authorizeAdmits,
  insufficientAuthorityOf,
  type AuthorizeOptions,
  type ActorSpec,
  type InsufficientAuthority,
  isAuthorizationRefusal,
  type SubjectMatcher,
} from "./auth/authorize.ts";
export { authenticate, type PrincipalClaims } from "./auth/authenticate.ts";
export { refusal as authorizationRefusal } from "./authorization-refusal.ts";
export { delegate, type DelegateOptions } from "./auth/delegate.ts";
export {
  classifyRejectionReason,
  diagnoseRejection,
  isExpiredTokenError,
  isInfrastructureError,
  type AuthRejectionDiagnosis,
  type AuthRejectionReason,
} from "./auth/error-classification.ts";
export { isPrincipalExpired } from "./auth/expiry.ts";
export { timingSafeStringEqual } from "./auth/timing-safe.ts";
export type {
  ActorMatcher,
  ClaimMappers,
  JwtAudience,
  OAuthPrincipal,
  OAuthTokenVerifier,
  OAuthValidatorAuthOptions,
  Principal,
  PrincipalProfile,
  TokenVerifier,
  ValidatorAuthOptions,
} from "./principal.ts";

export {
  DefaultExchange,
  TERMINAL_EXCHANGE_EVENTS,
  type Exchange,
  type ExchangeHeaders,
  deferralOf,
  exchangeTagsOf,
  HeadersKeys,
  type HeaderValue,
  type HeaderLiteral,
  isDropped,
  OperationType,
  principalOf,
  peerAddressOf,
  byPeerAddress,
  sourceOf,
  wasOutputValidated,
  type RoutecraftHeaders,
} from "./exchange.ts";

export {
  CraftContext,
  type MergedOptions,
  type StoreRegistry,
  RUNNER_INVOCATION,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type CraftConfig,
  type ShutdownConfig,
  type ShutdownOutcome,
} from "./context.ts";
export {
  definePlugin,
  type Execution,
  type Plugin,
  type PluginContext,
  type PluginRoutes,
  type RouteView,
  type RouteDefinitionView,
  type StopInfo,
} from "./kernel/plugin.ts";
export {
  port,
  type AnyPort,
  type Port,
  type PortLookup,
} from "./kernel/port.ts";
export {
  CACHE_STORE,
  ENFORCEMENT,
  RESILIENCE,
  type EnforcementPositions,
  type Position,
  type PositionRun,
  type PositionScope,
  type ResiliencePositions,
  type RouteKey,
} from "./kernel/positions.ts";
export {
  resiliencePlugin,
  resilienceProvider,
} from "./plugins/resilience/index.ts";
export { cachePlugin } from "./plugins/cache/index.ts";
export { authPlugin, enforcementProvider } from "./plugins/auth/index.ts";
export { AUTHORITY, authorityOf, type Authority } from "./kernel/authority.ts";
export {
  defaultAuthority,
  principalsPlugin,
} from "./plugins/principals/index.ts";
export { directPlugin } from "./plugins/direct/index.ts";
export {
  isHookRefusal,
  SLOTS,
  type ErrorHook,
  type ErrorHookInfo,
  type ExchangeHook,
  type ExchangePatch,
  type HookInfo,
  type HookRefusal,
  type Hooks,
  type HooksConfig,
  type MutateHook,
  type ObserveHook,
  type Phase,
  type PointDeclaration,
  type RouteHookView,
  type RunKind,
  type Slot,
  type StepHook,
  type StepHookInfo,
  type StepHookResume,
  type StepView,
  type ValidateHook,
  type WrapperHook,
} from "./kernel/hooks.ts";
export { type Capability, registerCapability } from "./capabilities.ts";
export { registerConfigApplier, type ConfigApplier } from "./config-applier.ts";
export {
  getProjectDiscoverers,
  mergeProjectConfig,
  registerProjectDiscoverer,
  type ProjectDiscoverer,
  type ProjectDiscovererOptions,
  type ProjectDiscoveryContext,
  type RegisteredProjectDiscoverer,
} from "./project-discoverer.ts";
export { type HttpConfig } from "./adapters/http/types.ts";

// Side-effect: register the config appliers for first-class config keys
// (`http`, `cron`, `direct`, `mail`, `telemetry`) so `defineProject({...})`
// materialises the wiring without users importing plugins manually. Each
// module also augments CraftConfig with its key; the core context has no
// adapter knowledge.
import "./plugins/server/config.ts";
import "./plugins/http/config.ts";
import "./plugins/ops/config.ts";
import "./adapters/cron/config.ts";
import "./adapters/direct/config.ts";
import "./adapters/mail/config.ts";
import "./adapters/carddav/config.ts";
import "./telemetry/config.ts";
import "./plugins/deferral/index.ts";
import "./plugins/credentials/index.ts";

export { httpPlugin } from "./plugins/http/plugin.ts";
export { serversPlugin } from "./plugins/server/plugin.ts";
export {
  requireWebIngress,
  WEB_INGRESS,
  type IngressHost,
} from "./plugins/server/registry.ts";
export {
  HTTP,
  type HttpMountContribution,
  type HttpMounts,
} from "./plugins/http/registry.ts";
export { normalizeStaticPathPrefix } from "./plugins/server/mount-path.ts";
export type {
  HttpMount,
  HttpMountAuth,
  HttpMountAuthPolicy,
  HttpMountContext,
  HttpServerDefinition,
  PathClaim,
  ServerDefinitions,
  WebIngress,
} from "./plugins/server/types.ts";
export { apiKey, type AuthHint } from "./plugins/http/auth.ts";
export {
  anyOf,
  type AnyOfAuthOptions,
  type AnyOfMember,
} from "./plugins/http/any-of.ts";
export {
  session,
  type SessionAuthOptions,
  type SessionRequestContext,
  type SessionResolution,
} from "./plugins/http/session.ts";
export type { SseEvent } from "./plugins/http/sse.ts";
export {
  bearerChallenge,
  buildProtectedResourceMetadata,
  PROTECTED_RESOURCE_METADATA_PATH,
  resourceMetadataUrlFor,
  type ProtectedResourceMetadata,
  type ProtectedResourceMetadataInput,
  type ResourceSite,
} from "./plugins/server/protected-resource.ts";
export {
  buildCorsHeaders,
  defaultLoopbackOriginResolver,
  resolveCorsOptions,
  type HttpCorsOptions,
  type HttpCorsOriginResolver,
} from "./plugins/server/cors.ts";

export { opsPlugin } from "./plugins/ops/plugin.ts";
export { defineIndicator } from "./plugins/ops/indicator.ts";
export {
  OPS,
  contributeOpsIndicator,
  type IndicatorContribution,
  type OpsService,
} from "./plugins/ops/store.ts";
export { OPS_TAG } from "./plugins/ops/tag.ts";
export { SITE_TAG } from "./adapters/site/tag.ts";
export {
  opsRoute,
  type OpsRouteOptions,
  type OpsRoutePrepare,
  type OpsRouteStart,
  type OpsRouteTool,
  type OpsScope,
} from "./plugins/ops/route.ts";
// Paging for ops route collections, so each carries the
// same cursor contract as the route listing rather than a second one.
export {
  DEFAULT_PAGE_SIZE,
  cursorScope,
  decodeCursor,
  encodeCursor,
  malformedCursor,
  parsePageQuery,
  takePage,
  type CursorScope,
  type PageFilter,
} from "./plugins/ops/pagination.ts";
// The read surface only. The ledger's mutators are the plugin's translation of
// framework events, and the store hands back the live instance, so a type that
// exposed them would let an app inject a transition nothing ever observed.
export type { HealthLedger } from "./plugins/ops/state.ts";
export type {
  CircuitState,
  ContextState,
  FailureDomain,
  Health,
  HealthChange,
  HealthComponent,
  HealthDetails,
  HealthDetailsExposure,
  HealthDetailValue,
  HealthReport,
  RouteHealthReport,
  HealthStatus,
  HealthView,
  Indicator,
  IndicatorDefinition,
  LivenessReport,
  OpsConfig,
  OpsDeferralSummary,
  OpsDispatchOutcome,
  OpsHealthOptions,
  OpsPage,
  OpsPluginOptions,
  OpsRouteDetail,
  OpsRouteHook,
  OpsRouteFilter,
  OpsRouteQuery,
  OpsRouteSchemas,
  OpsRouteSummary,
  OpsTier,
  OpsTiers,
  RouteLifecycle,
} from "./plugins/ops/types.ts";
export {
  OPS_SCOPE_DISPATCH,
  OPS_SCOPE_EVENTS,
  OPS_SCOPE_INTROSPECTION,
} from "./plugins/ops/types.ts";
// The client of that API, shared with the CLI so the wire is spoken in one
// place.
export {
  createOpsHttpClient,
  OpsClientError,
  type OpsBearerToken,
  type OpsDeferralFilter,
  type OpsExchangeFilter,
  type OpsFailureKind,
  type OpsHttpClient,
  type OpsHttpClientOptions,
} from "./plugins/ops/client.ts";
export { isLoopbackHostname } from "./shared/loopback.ts";
export type {
  OpsExchangeDetail,
  OpsExchangePage,
} from "./telemetry/ops-routes.ts";
export { standardSchemaFromJsonSchema } from "./shared/standard-schema.ts";
/** @deprecated Use `CraftConfig.direct` instead. Will be removed in next major version. */
export { type DirectConfig } from "./adapters/direct/types.ts";

export {
  outcome,
  isOutcome,
  REFUSAL_KINDS,
  type EndingAnswer,
  type Outcome,
  type OutcomeDefer,
  type OutcomeDeferRequest,
  type OutcomeDrop,
  type OutcomeFail,
  type OutcomeValue,
  type Refusal,
  type RefusalAnswer,
  type RefusalKind,
} from "./kernel/outcome.ts";
export {
  refusedBy,
  settlementOf,
  type RouteRefusal,
  type RunSettlement,
} from "./pipeline/settlement.ts";
export {
  httpResponse,
  type HttpResponseOptions,
} from "./adapters/http/response-headers.ts";

export {
  DefaultRoute,
  type Route,
  type RouteDefinition,
  type ErrorContext,
  type ErrorHandler,
  type RouteErrorOptions,
  type ForwardFn,
  type RouteDiscovery,
  type RouteVisibility,
  type RouteOrigin,
  type RouteSchemas,
  type KnownTag,
  type Tag,
} from "./route.ts";

export {
  type CallableSource,
  type GeneratorSource,
  type Source,
  type SourceLike,
  type SourceList,
  type SourceMeta,
  type Subscription,
} from "./operations/from.ts";

export { type Processor } from "./operations/process.ts";

export {
  type Destination,
  type CallableDestination,
  type SendContext,
  type ToTarget,
} from "./operations/to.ts";

export {
  type Splitter,
  type SplitResult,
  type SplitChild,
  splitChild,
  isSplitChild,
} from "./operations/split.ts";

export { type Aggregator, failedChildrenOf } from "./operations/aggregate.ts";

export {
  type Transformer,
  type CallableTransformer,
  type FieldTransform,
  mapper,
} from "./operations/transform.ts";

export { mask, type MaskFn, type MaskRules } from "./operations/mask.ts";

export {
  keep,
  type Grant,
  type KeepRule,
  type KeepRules,
  type KeepOptions,
} from "./operations/keep.ts";

export {
  type Validator,
  type CallableValidator,
  schema,
  type Validated,
} from "./operations/validate.ts";

export { type Filter } from "./operations/filter.ts";

export { SampleStep, type SampleOptions } from "./operations/sample.ts";

export { DedupeStep, type DedupeOptions } from "./operations/dedupe.ts";

// ResolvedDebounceOptions is @internal and deliberately NOT re-exported here
// (DEFINITION_OF_DONE.md: no new @internal symbols on the public entry
// point; the Resolved* exports above it are grandfathered).
export { DebounceStep, type DebounceOptions } from "./operations/debounce.ts";

export {
  PathBuilder,
  when,
  otherwise,
  type BranchBuilder,
  type ChoicePredicate,
  type Path,
  type WhenDescriptor,
  type OtherwiseDescriptor,
  type ChoiceDescriptor,
} from "./operations/choice.ts";

export { MulticastStep } from "./operations/multicast.ts";

export {
  DispatchStep,
  weighted,
  type DispatchStrategy,
  type DispatchStrategyName,
  type DispatchTarget,
  type WeightedTarget,
} from "./operations/dispatch.ts";

export { type HeaderSetter } from "./operations/header.ts";
export {
  type Correlation,
  type CallableCorrelator,
  type Correlator,
} from "./operations/correlate.ts";
export {
  adoptTraceContext,
  isJoinedJourney,
  isTraceContextMode,
  isTraceId,
  sendsTraceContext,
  sendsTraceContextFor,
  traceContextFor,
  traceContextOf,
  MAX_TRACE_ID_LENGTH,
  TRACE_CONTEXT_MODES,
  TRACE_SPANS,
  type AdoptedTraceHeaders,
  type InboundTraceContext,
  type SpanContextLike,
  type TraceContextCarrier,
  type TraceContextConfig,
  type TraceContextMode,
  type TraceSpans,
} from "./trace-context.ts";

export { type DeferOptions } from "./plugins/deferral/defer-step.ts";
export {
  type ResumeMapper,
  type ResumeOptions,
} from "./plugins/deferral/resume-step.ts";

export { type CallableAuthenticator } from "./operations/authenticate.ts";

export {
  type CallableDelegator,
  type DelegateStepOptions,
  type DelegationClaims,
} from "./operations/delegate.ts";

export {
  type Enricher,
  type CallableEnricher,
  type EnrichAggregator,
  only,
  none,
} from "./operations/enrich.ts";

export { WrapperStep, wrapper, type WrapperRun } from "./operations/wrapper.ts";
export { ErrorWrapperStep } from "./operations/error-wrapper.ts";
export {
  CacheWrapperStep,
  type CacheOptions,
  type ResolvedCacheOptions,
} from "./operations/cache-wrapper.ts";
export {
  type CacheProvider,
  MemoryCacheProvider,
  type MemoryCacheProviderOptions,
} from "./operations/cache-provider.ts";
export { DelayWrapperStep } from "./operations/delay-wrapper.ts";
export {
  TimeoutWrapperStep,
  type ResolvedTimeoutOptions,
} from "./operations/timeout-wrapper.ts";
export {
  RetryWrapperStep,
  isTransient,
  type RetryOptions,
  type ResolvedRetryOptions,
  type RetryStopReason,
} from "./operations/retry-wrapper.ts";
export {
  ThrottleWrapperStep,
  type ThrottleOptions,
  type ThrottleTimeUnit,
} from "./operations/throttle-wrapper.ts";
export {
  CircuitBreakerWrapperStep,
  type CircuitBreakerOptions,
  type CircuitBreakerState,
} from "./operations/circuit-breaker-wrapper.ts";
export {
  ConcurrencyWrapperStep,
  type ConcurrencyOptions,
  type ResolvedConcurrencyOptions,
} from "./operations/concurrency-wrapper.ts";

export {
  ContextBuilder,
  craft,
  RouteBuilder,
  type AnyRouteBuilder,
  type RoutesArgument,
  type PreFromBuilder,
  type PreFromSurface,
  type PreFromStaging,
  type PreFromTypedBuilder,
  type PreFromTypedSurface,
  type RouteOptions,
} from "./builder.ts";

/**
 * Type-only re-exports of the shared builder base and its type-state
 * machinery. `SetBody`, `SetDeferral` and `Retyped` are what a plugin's
 * `StepMethods` declaration types a call-site-generic method with.
 * `ExchangeOf` and `PathState` appear in signatures a user can see
 * (`ExchangeOf` in every callable-taking builder method, `PathState` in the
 * exported `Path` / `when()` / `otherwise()` types), so naming them has to
 * be possible without re-declaring them. The class value is deliberately
 * not re-exported: the base is not a public extension point and the
 * closed-world `Retyped` helper falls through to `never` for any subclass
 * outside the framework-owned set.
 */
export type {
  StepBuilderBase,
  BuilderState,
  ExchangeOf,
  PathState,
  SetBody,
  SetDeferral,
  BodyOf,
  FetchedBody,
  Retyped,
} from "./step-builder-base.ts";

export { CraftClient } from "./client.ts";

export {
  step,
  type Body,
  type FacetsOf,
  type FacetTypes,
  type DerivedStepMethods,
  type PluginMethods,
  type PluginRouteOptions,
  type RouteOptionFactory,
  type StepOptionFactory,
  type PluginOptionValues,
  type StepWrapper,
  type WrapperFactory,
  type StepFactory,
  type StepMethods,
  type TypedStep,
  type StepOptions,
} from "./kernel/steps.ts";
export type {
  ConfigKeyPlugins,
  DefaultPlugins,
  DefaultPluginTypes,
  ShippedPlugins,
  ShippedPluginTypes,
} from "./kernel/steps.ts";
export type { AuthFacet, AuthPlugin } from "./plugins/auth/index.ts";
export type { DeferralPlugin } from "./plugins/deferral/index.ts";
export {
  defineProject,
  installedPluginIds,
  projectOf,
  type Project,
} from "./project.ts";
export type { NextRouteState, RootState } from "./builder.ts";
export type { DeferralStepMethods } from "./plugins/deferral/steps.ts";
// The deferral plugin's method and facet types are declared there.
import "./plugins/deferral/steps.ts";

export {
  RoutecraftError,
  type RCCode,
  type RCMeta,
  type KnownErrorCategory,
  type ErrorCodeRegistry,
  rcError,
  registerErrorCodes,
  formatSchemaIssues,
  RC,
} from "./error.ts";

export {
  validateAgainst,
  isInputValidationFailure,
  type InputValidationFailure,
  isOutputValidationFailure,
  type OutputValidationFailure,
} from "./pipeline/validation.ts";
export {
  callerRefusalOf,
  wireIssues,
  type CallerRefusal,
  type CallerRefusalOrigin,
  type WireIssue,
  type WireIssues,
} from "./pipeline/caller-refusal.ts";
export { isStandardSchema } from "./shared/standard-schema.ts";
export { parseDuration } from "./shared/duration.ts";
export { anySignal } from "./shared/abort.ts";
export {
  MANUAL_REFRESH,
  NEVER_FORCE,
  evaluateEnablementOnce,
} from "./enablement.ts";
export type {
  EnablementDeclaration,
  EnablementOptions,
  EnablementPredicate,
  EnablementState,
  EnablementVerdict,
  RefreshCadence,
} from "./enablement.ts";
export type { Duration, DurationUnit } from "./shared/duration.ts";

export {
  isCraftContext,
  isRoute,
  isProject,
  isRouteBuilder,
  isRouteDefinition,
  isRoutecraftError,
  rcCodeOf,
  isExchange,
} from "./brand.ts";

export {
  type DirectEndpointRegistry,
  type ResolveKey,
  type ResolveBody,
  type RegisteredDirectEndpoint,
} from "./registry.ts";

export {
  createLogger,
  defaultLogger,
  DEFAULT_REDACT,
  childBindings,
  logFileDiversion,
  type LogFileDiversion,
  type Logger,
  type LogFn,
  type LogLevel,
  type StepLogLevel,
  type LogThreshold,
  type LogBindings,
  type DefaultLoggerOptions,
} from "./logger.ts";

export { shutdownHandler } from "./shutdown.ts";

export { tagAdapter, factoryArgs } from "./adapters/shared/factory-tag.ts";
export { loadOptionalPeer } from "./adapters/shared/optional-peer.ts";

export {
  type OnParseError,
  DEFAULT_ON_PARSE_ERROR,
} from "./adapters/shared/parse.ts";

export {
  type Adapter,
  type Consumer,
  type ConsumerDeps,
  type ConsumerType,
  type ErrorHandlerScope,
  type DiagnosableClaim,
  type EventDetailsMap,
  type JoseErrorCode,
  type EventName,
  type EventHandler,
  type EventPayload,
  type ExchangeSnapshot,
  type ExchangeSnapshotEnvelope,
  type SubscribeOptions,
  type ExchangeScoped,
  type ExchangeLifecycle,
  forRoute,
  type Message,
  type ProcessingQueue,
  type Step,
  type StepContext,
  type StepSignalContext,
  type StepRouteView,
  type StepOutcome,
  type StepOutcomeMetadata,
} from "./types.ts";

export { SimpleConsumer } from "./consumers/simple.ts";

export { BatchConsumer, type BatchOptions } from "./consumers/batch.ts";

export { simple } from "./adapters/simple/index.ts";
export { noop } from "./adapters/noop/index.ts";
export { direct } from "./adapters/direct/index.ts";
export { timer } from "./adapters/timer/index.ts";
export { cron } from "./adapters/cron/index.ts";
export { http } from "./adapters/http/index.ts";
export {
  site,
  type SiteAsset,
  type SiteCacheOptions,
  type SiteCsp,
  type SiteOptions,
} from "./adapters/site/index.ts";
export {
  isRedirect,
  HTTP_REDIRECT_STATUSES,
} from "./adapters/http/redirect.ts";
export { file } from "./adapters/file/index.ts";
export { directory } from "./adapters/directory/index.ts";
export { html } from "./adapters/html/index.ts";
export { json } from "./adapters/json/index.ts";
export { csv } from "./adapters/csv/index.ts";
export { xml } from "./adapters/xml/index.ts";
export { jsonl } from "./adapters/jsonl/index.ts";
export { group } from "./adapters/group/index.ts";
export { event } from "./adapters/sources/event/index.ts";
export { mail } from "./adapters/mail/index.ts";
export { carddav } from "./adapters/carddav/index.ts";
export {
  argv,
  argvRouteIds,
  describeArgvRoute,
  type ArgvRouteHelp,
  type RunnerInvocation,
  type RunnerOutcome,
} from "./adapters/argv/index.ts";
export { commandLineInput } from "./adapters/argv/command-line.ts";

export {
  type HttpClientOptions,
  type HttpResult,
  type HttpMethod,
  type HttpRedirectMode,
  type HttpRequestPayload,
  type HttpResponder,
  type HttpRespondContext,
  type HttpRespondRequest,
  type HttpResponseBodyMode,
  type HttpResponseDescriptor,
  type HttpResponseHeaders,
  type QueryParams,
  type HttpServerOptions,
  type HttpResponseDocs,
  type HttpPluginOptions,
  type HttpRequestBody,
  type HttpResponseHint,
  type HttpAuth,
  type ApiKeyAuthOptions,
  type HttpBuiltinsOptions,
  type HttpBuiltinOptions,
  type HttpOpenApiBuiltinOptions,
  type HttpOpenApiInfo,
  type HttpWebhookSignatureOptions,
  type HttpWebhookSignatureScheme,
} from "./adapters/http/index.ts";
export {
  DIRECT,
  type DirectRegistry,
  type DirectBaseOptions,
  type DirectChannel,
  type DirectChannelType,
  type DirectClientOptions,
  type DirectOptions,
  type DirectServerOptions,
} from "./adapters/direct/index.ts";
export { type TimerOptions, TimerHeaders } from "./adapters/timer/index.ts";
export {
  type CronExpression,
  type CronOptions,
  CronHeaders,
} from "./adapters/cron/index.ts";
export {
  type FileOptions,
  type FileAdapter,
  FileHeaders,
} from "./adapters/file/index.ts";
export {
  type DirectoryOptions,
  type DirectoryAdapter,
  type DirectoryChunkedAdapter,
  type DirectoryEntry,
} from "./adapters/directory/index.ts";
export {
  type HtmlOptions,
  type HtmlResult,
  type HtmlAdapter,
} from "./adapters/html/index.ts";
export {
  type JsonOptions,
  type JsonTransformerOptions,
  type JsonFileOptions,
  type JsonFileAdapterType,
} from "./adapters/json/index.ts";
export {
  type CsvOptions,
  type CsvTransformerOptions,
  type CsvFileOptions,
  type CsvRow,
  type CsvData,
  type CsvAdapter,
  type CsvChunkedAdapter,
  CsvHeaders,
} from "./adapters/csv/index.ts";
export {
  type XmlOptions,
  type XmlTransformerOptions,
  type XmlFileOptions,
  type XmlParseOptions,
  type XmlBuildOptions,
  type XmlData,
  type XmlAdapter,
} from "./adapters/xml/index.ts";
export {
  type JsonlOptions,
  type JsonlFileOptions,
  type JsonlTransformerOptions,
  type JsonlAdapter,
  type JsonlChunkedAdapter,
  JsonlHeaders,
} from "./adapters/jsonl/index.ts";
export { type GroupOptions } from "./adapters/group/index.ts";
export {
  cosine,
  type CosineOptions,
  type Comparator,
} from "./adapters/cosine/index.ts";
export {
  type EventFilter,
  type EventSourceOptions,
} from "./adapters/sources/event/index.ts";

export {
  telemetryPlugin,
  openTelemetryReader,
  TELEMETRY,
  TELEMETRY_EXCHANGE_STATUSES,
  METER,
} from "./telemetry/index.ts";
export {
  TOOL_SOURCE,
  type ToolSources,
  type ToolSourceOptions,
} from "./tool-source.ts";
export type {
  TelemetryExclude,
  TelemetryOptions,
  TelemetrySqliteOptions,
  TelemetryLogOptions,
  TelemetryRetention,
  TelemetrySnapshotOptions,
  TelemetryEvent,
  TelemetryRecord,
  TelemetryRecordQuery,
  TelemetryReader,
  TelemetryReaderOptions,
  TelemetryStore,
  TelemetryQueries,
  TelemetryRouteSummary,
  TelemetryExchangeRecord,
  TelemetryExchangeStatus,
  TelemetryExchangePage,
  TelemetryPrincipal,
  TelemetryStep,
  TelemetryEventRecord,
  TelemetrySnapshotRecord,
  TelemetryEventSnapshot,
  TelemetryEventSnapshotQuery,
  TelemetryMetrics,
  TelemetryPage,
  TelemetryExchangeQuery,
  TelemetryExchangeFilter,
  TelemetryExchangeGroup,
  TelemetryExchangeCount,
  TelemetryJourney,
  TelemetryJourneyDetail,
  TelemetryJourneyExchange,
  TelemetryJourneyExchangeStatus,
  TelemetryJourneyQuery,
  TelemetryJourneyRoute,
  TelemetryJourneyStatus,
  TelemetryEventQuery,
  TelemetryTrafficQuery,
  TelemetryTraffic,
  TelemetryRollupQuery,
  TelemetryRollupPoint,
  TelemetryRollupTotal,
  TelemetryRollupSeries,
  TelemetryRollups,
  Meter,
  Counter,
  Histogram,
  MeterLabels,
  HistogramOptions,
  RollupResolution,
} from "./telemetry/index.ts";

// The minimal sqlite surface every storage subsystem shares. Published
// because the CLI's telemetry reader sits on the same shape, and a store
// backend written outside this repo needs it to type its driver.
export type {
  SqliteDatabase,
  SqliteDatabaseConstructor,
  SqliteStatement,
} from "./shared/sqlite/types.ts";
// The sqlite seam another package opens a store on: @routecraft/ai opens
// its session store on the same runtime split (bun:sqlite under Bun,
// better-sqlite3 as an optional peer under Node) with the same path
// resolution, busy classification and migration runner, and a package
// cannot reach a deep import of core. The first brick of #601, shared
// rather than copied.
export {
  resolveSqliteDriver,
  type ResolvedSqliteDriver,
  type SqliteDriverLoaders,
  type SqliteDriverName,
} from "./shared/sqlite/driver.ts";
export {
  describeSqliteFile,
  isSqliteBusy,
  resolveDatabasePath,
  REWRITE_ADVICE,
  SQLITE_APPLICATION_IDS,
  sqliteApplicationName,
  sqliteWriteTransaction,
  type SqliteApplicationId,
  type SqliteMigrationFailure,
  type SqliteSchema,
} from "./shared/sqlite/database.ts";
export {
  openSqliteStore,
  type SqliteStore,
  type SqliteStoreOptions,
} from "./shared/sqlite/store.ts";
export {
  claimDatabasePath,
  releaseClaimant,
  type SqlitePathConflict,
} from "./shared/sqlite/claims.ts";

// Credentials for upstreams: the port and its store contract for anyone
// writing a backend, the shipped backends, the seed a server imports, and
// the environment-variable names. @routecraft/ai's connect() and the CLI's
// `craft connect` read and write through these.
export {
  CREDENTIALS,
  type CredentialRecord,
  type CredentialStore,
  type CredentialWrite,
  type StoredCredential,
} from "./plugins/credentials/types.ts";
export {
  callerCredentialOwner,
  callerCredentialPrefix,
  parseCallerCredentialOwner,
  takeCredential,
} from "./kernel/credentials.ts";
export {
  credentialsPlugin,
  credentialsConfigOf,
  openCredentialStore,
  CREDENTIALS_STORE_ENV,
  type CredentialsConfig,
  type CredentialStoreConfig,
} from "./plugins/credentials/index.ts";
export {
  type CredentialLogin,
  type CredentialRevocation,
  type CredentialLoginIO,
} from "./kernel/tooling.ts";
export { MemoryCredentialStore } from "./plugins/credentials/memory-store.ts";
export {
  type PluginTooling,
  type ToolingCommand,
  type ToolingContext,
  type ToolingResult,
} from "./kernel/tooling.ts";
export {
  pluginTooling,
  scopedCredentialStore,
  type InstalledTooling,
} from "./tooling.ts";
export {
  SqliteCredentialStore,
  DEFAULT_CREDENTIALS_DB_PATH,
} from "./plugins/credentials/sqlite-store.ts";
export {
  CREDENTIALS_KEY_ENV,
  createSealer,
  sealerFromEnv,
  type CredentialSealer,
} from "./plugins/credentials/seal.ts";
export {
  CREDENTIALS_SEED_ENV,
  encodeCredentialSeed,
  decodeCredentialSeed,
  importCredentialSeed,
  type CredentialSeedEntry,
} from "./plugins/credentials/seed.ts";

// The continuation protocol (hashing, serialization, park and resume) is the
// kernel's, and the deferral plugin provides storage and token minting over
// it. Only the surface a user touches is published:
// configuration, the store contract for anyone writing a backend, the two
// shipped backends, and the environment-variable names.
export {
  DEFAULT_DEFERRAL_DB_PATH,
  MemoryDeferralStore,
  DEFERRED_JSON_SCHEMA,
  CONTINUATIONS,
  DEFERRAL_SECRET_ENV,
  DEFERRAL_STORE_ENV,
  SqliteDeferralStore,
  DeferralHeaders,
  isDeferSignal,
  isDeferred,
  continuationsOf,
  routeCanDefer,
  stepStateFingerprint,
  deferredSchema,
  deferralPlugin,
} from "./plugins/deferral/public.ts";
export type {
  ExpiredScanCursor,
  NewDeferral,
  DeferRequest,
  DeferAsideRequest,
  DeferRevival,
  DeferHandle,
  DeferHandleFor,
  NextStepDeferHandle,
  ResumeFn,
  DeferDeclaration,
  DeferringStep,
  DeferringAdapter,
  ResumingStep,
  DeferSite,
  PendingDeferralSummary,
  PrincipalRef,
  DeferralPrincipal,
  Continuations,
  ContinuationsView,
  ResumeAcknowledgment,
  ResumeAuthorizer,
  ResumeAuthorizerInput,
  ResumeElevator,
  ResumeRequest,
  RevivalOptions,
  Deferred,
  DeferralRecordView,
  DeferralAffordance,
  SerializedExchange,
  SerializedOutcome,
  Deferral,
  ErrorPathRecord,
  DeferralCasResult,
  DeferralClaim,
  DeferralClaimId,
  DeferralClaimResult,
  DeferralConfig,
  DeferralDeadlineCursor,
  DeferralDeadlineQuery,
  DeferralListCursor,
  DeferralListQuery,
  DeferralSummary,
  DeferralSchema,
  DeferralResumption,
  DeferralRuntime,
  ResumeTokenPayload,
  ResumeTokenSigning,
  DeferralState,
  DeferralOutcome,
  DeferralWaitingFor,
  DeferralStore,
  DeferralStoreConfig,
} from "./plugins/deferral/public.ts";
export {
  claimed,
  claimedBy,
  claimResultOf,
  resumable,
  summariseDeferral,
} from "./plugins/deferral/public.ts";
export {
  type MailAuth,
  type MailCredentials,
  type MailTokenAuth,
  type MailReconnectOptions,
  type MailServerOptions,
  type MailClientOptions,
  type MailOptions,
  type MailBody,
  type MailMessage,
  type MailAttachment,
  type MailSendPayload,
  type MailFetchResult,
  type MailFolderAdapter,
  type MailContextConfig,
  type MailAccountConfig,
  type MailAccountImapConfig,
  type MailAccountSmtpConfig,
  type MailAction,
  type MailMoveAction,
  type MailCopyAction,
  type MailDeleteAction,
  type MailFlagAction,
  type MailUnflagAction,
  type MailAppendAction,
  type MailTargetExtractor,
  type MailSender,
  type MailTrusted,
  type EmailAddress,
  type ForwardHop,
  type ForwardType,
  type TrustLevel,
  analyzeHeaders,
  parseAuthResults,
  ANALYSIS_HEADER_NAMES,
  MailClientManager,
  MailHeaders,
} from "./adapters/mail/index.ts";
export {
  CarddavAdapter,
  CarddavClientManager,
  CARDDAV,
  DEFAULT_CARDDAV_SERVER_URL,
  CarddavHeaders,
  VCard,
  VCardProperty,
  parseVCard,
  VCARD,
  VPARAM,
  type KnownProperty,
  type KnownParam,
  type CarddavOptions,
  type CarddavServerOptions,
  type CarddavClientOptions,
  type CarddavContextConfig,
  type CarddavAccountConfig,
  type CarddavAction,
  type CarddavTargetExtractor,
  type CarddavDriverClient,
  type DAVAddressBookLike,
  type DAVVCardLike,
  type ResolvedCarddavConnection,
  type VCardBody,
  type VCardPropertyData,
  type VCardPropertyOptions,
  type VCardParam,
} from "./adapters/carddav/index.ts";
export { NESTED_STEPS, AUTHENTICATES, DEFERS, RESUMES } from "./dsl-symbol.ts";
export type { NestedSteps, NestingStep } from "./kernel/continuation/sites.ts";
export {
  IDENTITY,
  identified,
  secret,
  versioned,
  type Identity,
  type IdentityValue,
  type Identified,
  type IdentifiedStep,
  type IdentifiedAdapter,
  type SecretMarker,
  type VersionedMarker,
} from "./kernel/continuation/identity.ts";
export { principalRef } from "./kernel/continuation/principal-ref.ts";

export {
  applicationOf,
  applicationState,
  lookupOf,
  type ApplicationKey,
  type ApplicationState,
} from "./kernel/application.ts";
