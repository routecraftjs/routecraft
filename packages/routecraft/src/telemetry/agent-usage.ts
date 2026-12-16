/**
 * The instruments the agent plugin feeds and `GET /ops/usage` reads: one
 * contract shared by its writer in `@routecraft/ai` and its reader here, so
 * a rename breaks the build rather than zeroing the usage read.
 *
 * Each token kind is its own instrument with the same labels as the run
 * count, so the four sum to every token a run spent (`input` is the input
 * neither read from nor written to the cache) and a label set past the
 * meter's series cap folds into overflow alike for all of them.
 *
 * @internal
 */
export const AGENT_RUNS_INSTRUMENT = "routecraft.agent.runs";

/** Token instruments by the `/ops/usage` field they sum into. @internal */
export const AGENT_TOKEN_INSTRUMENTS = {
  inputTokens: "routecraft.agent.tokens.input",
  outputTokens: "routecraft.agent.tokens.output",
  cacheReadTokens: "routecraft.agent.tokens.cache_read",
  cacheWriteTokens: "routecraft.agent.tokens.cache_write",
} as const;
