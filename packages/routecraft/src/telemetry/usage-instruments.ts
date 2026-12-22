/**
 * The instruments `@routecraft/ai` feeds and `GET /ops/usage` reads: one
 * contract shared by their writer there and their reader here, so a rename
 * breaks the build rather than zeroing the usage read.
 *
 * Runs are counted per finished agent run. Calls, tokens and cost are
 * counted per model request, so `llm()` steps, failed runs and cancelled
 * runs count too. Each token kind is its own instrument, so the four sum to
 * every token spent: `input` is the input neither read from nor written to
 * the cache.
 *
 * @internal
 */
export const AGENT_RUNS_INSTRUMENT = "routecraft.agent.runs";

/** Counts model requests. @internal */
export const MODEL_CALLS_INSTRUMENT = "routecraft.model.calls";

/** Token instruments by the `/ops/usage` field they sum into. @internal */
export const MODEL_TOKEN_INSTRUMENTS = {
  inputTokens: "routecraft.model.tokens.input",
  outputTokens: "routecraft.model.tokens.output",
  cacheReadTokens: "routecraft.model.tokens.cache_read",
  cacheWriteTokens: "routecraft.model.tokens.cache_write",
} as const;

/** What the provider reported it charged, labelled by `currency` too. @internal */
export const MODEL_COST_INSTRUMENT = "routecraft.model.cost";
