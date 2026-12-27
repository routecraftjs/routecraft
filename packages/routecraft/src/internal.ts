/**
 * `@routecraft/routecraft/internal`: the names a sibling `@routecraft/*`
 * package needs and a third party must not build on.
 *
 * Two kinds of thing live here and nothing else: the hooks
 * `@routecraft/testing` uses to override an adapter and describe a step's
 * identity, and build helpers the first-party packages share so they apply
 * one rule rather than a copy of it. The subpath carries no compatibility
 * promise: a name may change or go in any release, and an import from
 * outside the `@routecraft` scope is unsupported.
 *
 * This file is bundled on its own, apart from the main entry, so everything
 * it reaches exists twice at runtime. A module-level registry or cache
 * reached through here would be a second copy of the one the main entry
 * holds, and a class from here is not the main entry's class: identity
 * crosses the two bundles through `Symbol.for` and brands only, never
 * through `instanceof`. A capability an outsider needs gets a public export from the main
 * entry; it never arrives through this file.
 *
 * @internal
 * @packageDocumentation
 */
export {
  RC_ADAPTER_OVERRIDES,
  SOURCE_FIXTURE,
  isSourceFixture,
  type AdapterOverride,
  type AdapterSendCall,
  type AdapterSourceCall,
  type SendOverrideHandler,
  type SourceFixture,
  type SourceMessage,
  type SourceOverrideBehavior,
} from "./testing-hooks.ts";
export {
  describeSteps,
  type InferredNode,
  type StepsDescription,
} from "./kernel/continuation/identity.ts";
export {
  checkedNotice,
  readableNotice,
  type DeferNotice,
} from "./kernel/continuation/notice.ts";
export { clipText } from "./shared/text.ts";
export { startTimer } from "./shared/timer.ts";
export { runOf } from "./shared/run-of.ts";
export {
  principalIdentity,
  type PrincipalIdentity,
} from "./operations/principal-identity.ts";
export {
  RENAMED_TO_INPUT,
  rejectStaleOptions,
} from "./shared/stale-options.ts";
export { isDevelopmentRuntime } from "./shared/runtime-env.ts";
export {
  compareRuntimeVersion,
  parseRuntimeVersion,
  type RuntimeVersion,
} from "./shared/runtime-version.ts";
export { sqliteWriteTransaction } from "./shared/sqlite/database.ts";
export { opsItem } from "./plugins/ops/not-found.ts";
export { opsInput } from "./plugins/ops/input.ts";
export {
  TOOL_NAME_CHARACTER_CLASS,
  TOOL_NAME_MAX_LENGTH,
} from "./tool-source.ts";
export { PAGE_FIELDS } from "./plugins/ops/pagination.ts";
export { refuseBrowserCredential } from "./plugins/http/credentials.ts";
export { parseCookies } from "./plugins/http/cookies.ts";
export { carryAdmission } from "./auth/admission.ts";
export {
  AGENT_RUNS_INSTRUMENT,
  MODEL_CALLS_INSTRUMENT,
  MODEL_COST_INSTRUMENT,
  MODEL_TOKEN_INSTRUMENTS,
} from "./telemetry/usage-instruments.ts";
export { storesUnsealed } from "./plugins/credentials/unsealed.ts";
