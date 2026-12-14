import { defaultLogger, rcError } from "@routecraft/routecraft";
import {
  optionalBoolean,
  optionalEnum,
  optionalNestedRecord,
  optionalNumber,
  optionalPositiveInt,
  optionalStringArray,
  readMarkdownSource,
  requireString,
  type ParsedMarkdown,
} from "../block/markdown.ts";
import { validateAdvertisedChoices } from "./advertised.ts";
import { tools } from "./tools/index.ts";
import type { ToolSelection } from "./tools/selection.ts";
import { isBlockMode, type BlockMode } from "../block/types.ts";
import type { LlmModelId, LlmReasoningEffort } from "../llm/types.ts";
import type { AgentRegisteredOptions } from "./types.ts";

/**
 * Filename that turns a directory under `agents/` into a single agent
 * bundle. The directory is the agent's home: it holds the definition
 * and any assets scoped to that agent, and is never descended into for
 * further agents.
 *
 * @internal
 */
export const AGENT_BUNDLE_FILENAME = "AGENT.md";

/**
 * Directory name reserved inside `agents/` at every depth. It belongs
 * to the enclosing agent bundle and is loaded by `skills()`, never by
 * the agent walk.
 *
 * @internal
 */
export const AGENT_RESERVED_DIRECTORIES = ["skills"] as const;

/**
 * The sampling block as frontmatter. Every one of these is a scalar or a
 * plain map, so YAML expresses them directly and there is no reason a
 * markdown-authored agent should be the one surface that cannot set them:
 * `reasoning` in particular is per-agent by nature, and markdown is where the
 * many-small-agents-on-one-model population lives.
 *
 * Listed as literals rather than derived from `SAMPLING_OPTION_KEYS` because
 * each needs its own validator below, so a new sampling option has to be
 * considered here rather than silently admitted as unvalidated YAML.
 */
const SAMPLING_FRONTMATTER_KEYS = [
  "temperature",
  "maxTokens",
  "topP",
  "frequencyPenalty",
  "presencePenalty",
  "reasoning",
  "providerOptions",
] as const;

/** The levels {@link LlmReasoningEffort} admits, for frontmatter validation. */
const REASONING_LEVELS: readonly LlmReasoningEffort[] = [
  "none",
  "low",
  "medium",
  "high",
];

/**
 * Frontmatter fields this loader maps. Claude's subagent schema covers
 * more (`permissionMode`, `mcpServers`, `hooks`, `memory`,
 * `background`, `effort`, `isolation`, `color`, `initialPrompt`, ...)
 * which we will add as the underlying features land. Any other key is
 * ignored with a warning rather than throwing: tolerance is what keeps
 * "drop your `.claude/agents/` tree in unchanged" true, and a file
 * written for a harness that grows a new key must not stop booting
 * this one.
 */
const SUPPORTED_AGENT_KEYS = new Set([
  "name",
  "description",
  "model",
  "maxTurns",
  "tools",
  "disallowedTools",
  "principal",
  "skills",
  ...SAMPLING_FRONTMATTER_KEYS,
]);

/**
 * Claude model aliases mapped to the full `provider:model` form. The
 * targets are pinned rather than "whatever is newest", because an
 * agent whose model silently changes under it is not reproducible;
 * write the full form to pick a different version.
 */
const MODEL_ALIASES: Record<string, LlmModelId> = {
  opus: "anthropic:claude-opus-4-7" as LlmModelId,
  sonnet: "anthropic:claude-sonnet-4-6" as LlmModelId,
  haiku: "anthropic:claude-haiku-4-5" as LlmModelId,
};

/**
 * Claude Code's built-in tool names. A reference to one of these that
 * this runtime does not provide is dropped with a warning instead of
 * failing the load, so an agent file written for a coding harness
 * still boots here with its remaining tools. A genuinely unknown name
 * is still a hard error, because that is a typo or a missing
 * registration rather than a known gap.
 *
 * The check runs against the live catalog, so the moment an app, or
 * the `craft-harness` template (#588), registers a route under one of
 * these names it resolves normally and no entry has to be removed
 * from this list. Routecraft ships none of them itself: a tool an
 * agent reaches for is composed per `.standards/package-boundaries.md`
 * section 6.1, not built into the framework.
 */
const CLAUDE_BUILTIN_TOOLS = new Set([
  "Bash",
  "BashOutput",
  "Edit",
  "Glob",
  "Grep",
  "KillShell",
  "MultiEdit",
  "NotebookEdit",
  "Read",
  "SlashCommand",
  "Task",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
  "Write",
]);

/**
 * Fields whose values are not YAML-expressible today (function-form block
 * resolvers, Standard Schema objects with a live `validate` function).
 * They get a pointed error instead of the generic "not yet supported"
 * one: the override map is their home unless a serializable form (say, a
 * JSON Schema string for `output`) is ever adopted.
 */
const OVERRIDE_ONLY_AGENT_KEYS = new Set(["blocks", "output"]);

/**
 * Per-agent override layered on top of the markdown frontmatter. Only
 * the fields that make sense to override at config time are exposed
 * here. Lifecycle fields like `validate` and `onDelta` belong in code
 * (markdown frontmatter cannot express closures) so set those on the
 * agent at the call site or via `agentPlugin({ defaultOptions })`.
 *
 * `principal` accepts the full {@link AgentRegisteredOptions.principal}
 * shape here (`boolean | AgentPrincipalRenderer`). Frontmatter can only
 * carry the boolean form; reach for the override (or
 * `agentPlugin({ defaultOptions })`) when an agent needs the
 * function-renderer form that YAML cannot express.
 *
 * `output` is override-only, mirroring `blocks`: a Standard Schema is a
 * live object with a `validate` function, so YAML frontmatter can never
 * express one. Supply the schema here to give a markdown-defined agent
 * structured output (the parsed value lands on `AgentResult.output`).
 */
export interface AgentMarkdownOverride extends Partial<
  Pick<
    AgentRegisteredOptions,
    | "description"
    | "model"
    | "models"
    | "reasoning"
    | "reasoningLevels"
    | "maxTurns"
    | "tools"
    | "principal"
    | "blocks"
    | "output"
  >
> {
  /**
   * Replace the system prompt loaded from the markdown body. Useful
   * when a deployment wants to swap a tone or constraint without
   * editing the source file.
   */
  system?: string;
}

/**
 * One agent as it was found on disk, before per-agent overrides are
 * applied. Carries the location the definition came from so a caller
 * that composes further content (the `craft start` discoverer reading
 * a bundle's `skills/` folder, a startup log naming each agent's
 * source) does not have to walk the tree a second time.
 *
 * @internal
 */
export interface LoadedAgentFile {
  /** Agent id, taken from the frontmatter `name` field. */
  name: string;
  /** Options ready to register, minus any caller-supplied override. */
  agent: AgentRegisteredOptions;
  /** Absolute path of the markdown file the agent was read from. */
  source: string;
  /**
   * Absolute path of the bundle directory when the agent was defined
   * as `<name>/AGENT.md`. Absent for a flat `<name>.md` file, whose
   * base directory is `dirname(source)`.
   */
  bundleDirectory?: string;
  /**
   * The `skills:` frontmatter list in declared order, validated but
   * unresolved. Refs are local paths or `npm:` package refs; resolving
   * them against disk and composing the result into the agent's blocks
   * is the caller's job, because a local path is relative to the agent
   * file and the composition order involves sources this loader knows
   * nothing about.
   */
  skills?: readonly SkillRef[];
}

/**
 * One `skills:` frontmatter entry. A plain string entry reads as
 * `{ ref, mode: "progressive" }`; the object form lets the agent ask
 * for a skill's whole body in the system prompt (`mode: "inject"`),
 * which is the agent's call rather than the skill's because the same
 * skill can be reference material for one agent and a standing rule
 * for another.
 */
export interface SkillRef {
  /** Local path relative to the agent file, or an `npm:` package ref. */
  ref: string;
  /** How the skills under `ref` reach the model. */
  mode: BlockMode;
}

const SKILL_REF_KEYS = new Set(["ref", "mode"]);

/** A YAML alias can make an entry refer to itself, which `JSON.stringify` cannot print. */
function describeEntry(entry: unknown): string {
  try {
    return JSON.stringify(entry);
  } catch {
    return typeof entry;
  }
}

/**
 * Read the `skills:` frontmatter list. Each entry is a ref string or a
 * `{ ref, mode? }` mapping; anything else is a malformed file and
 * throws RC5003 naming the entry, at load rather than at resolution,
 * so a typo in `mode` never silently falls back to progressive.
 *
 * @internal
 */
function optionalSkillRefs(
  value: unknown,
  source: string,
): SkillRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": frontmatter field "skills" must be a list of refs.`,
    });
  }
  return value.map((entry: unknown, index): SkillRef => {
    const where = `Markdown file "${source}": frontmatter "skills" entry ${index + 1} (${describeEntry(entry)})`;
    if (typeof entry === "string") {
      if (entry.trim() === "") {
        throw rcError("RC5003", undefined, {
          message: `${where} is an empty ref.`,
        });
      }
      return { ref: entry, mode: "progressive" };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw rcError("RC5003", undefined, {
        message: `${where} must be a ref string or a { ref, mode } mapping.`,
      });
    }
    const fields = entry as Record<string, unknown>;
    const unknownKey = Object.keys(fields).find(
      (key) => !SKILL_REF_KEYS.has(key),
    );
    if (unknownKey !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `${where} has unknown key "${unknownKey}"; only "ref" and "mode" are read.`,
      });
    }
    const { ref, mode = "progressive" } = fields;
    if (typeof ref !== "string" || ref.trim() === "") {
      throw rcError("RC5003", undefined, {
        message: `${where} needs a non-empty "ref".`,
      });
    }
    if (!isBlockMode(mode)) {
      throw rcError("RC5003", undefined, {
        message: `${where}: "mode" must be "inject" or "progressive" (got ${describeEntry(mode)}).`,
      });
    }
    return { ref, mode };
  });
}

/**
 * Read a tool reference list from frontmatter. Accepts the YAML array
 * form and Claude Code's comma-separated string
 * (`tools: Read, Grep, Bash`), which is what an unmodified agent file
 * carries.
 *
 * @internal
 */
function optionalToolRefs(
  value: unknown,
  field: string,
  source: string,
): string[] | undefined {
  if (typeof value === "string") {
    const refs = value
      .split(",")
      .map((ref) => ref.trim())
      .filter((ref) => ref !== "");
    if (refs.length === 0) {
      throw rcError("RC5003", undefined, {
        message: `Markdown file "${source}": frontmatter field "${field}" is an empty string. Remove the key or list at least one tool.`,
      });
    }
    return refs;
  }
  return optionalStringArray(value, field, source);
}

/**
 * Whether a `disallowedTools` entry removes a granted reference.
 *
 * A tool is named by exactly one reference, so a denial matches the
 * grant it names and nothing else. `Direct(a)` denies that route and
 * leaves `Direct(b)` alone.
 *
 * @internal
 */
function isDeniedBy(granted: string, denial: string): boolean {
  return granted.trim() === denial.trim();
}

/**
 * Build the agent's tool selection from its frontmatter references.
 *
 * Two Claude-compatibility rules live here rather than in `tools()`,
 * because they are properties of a dropped-in file and not of the
 * selection grammar:
 *
 * - A reference to a Claude built-in this runtime does not provide is
 *   dropped with a warning. Resolution runs per dispatch, so the
 *   warning is emitted once per name per selection.
 * - `disallowedTools` removes references from the agent's own list.
 *   It cannot reach an inherited `defaultOptions.tools`, because a
 *   per-agent list replaces that default outright rather than
 *   narrowing it.
 *
 * @internal
 */
function toolSelection(
  refs: string[],
  disallowed: readonly string[],
  source: string,
): ToolSelection {
  const denied = new Set(disallowed.map((entry) => entry.trim()));
  // A deny that names something the agent never had is a typo, and the
  // tool it meant to remove stays granted. Same reason a deny with no
  // allow throws: a field whose whole purpose is removing capability
  // must not fail quietly.
  for (const ref of denied) {
    if (!refs.some((granted) => isDeniedBy(granted, ref))) {
      defaultLogger().warn(
        `Markdown file "${source}": "disallowedTools" names "${ref}", which is not in "tools", so the entry removes nothing. Check the spelling.`,
      );
    }
  }
  const warned = new Set<string>();
  return tools((catalog) => {
    const registered = new Set(catalog.fns.map((fn) => fn.name));
    const kept: string[] = [];
    for (const ref of refs) {
      const name = ref.trim();
      if (denied.has(name)) continue;
      if (!registered.has(name) && CLAUDE_BUILTIN_TOOLS.has(name)) {
        if (!warned.has(name)) {
          warned.add(name);
          defaultLogger().warn(
            `Markdown file "${source}": tool "${name}" is a Claude Code built-in this runtime does not provide; skipping it for this agent.`,
          );
        }
        continue;
      }
      kept.push(ref);
    }
    return kept;
  });
}

/**
 * What the frontmatter `model` field resolved to: the default the agent
 * runs on, and the ordered list it offers when the file authored one.
 *
 * @internal
 */
interface ResolvedModelField {
  model?: LlmModelId;
  models?: LlmModelId[];
}

/**
 * Resolve the frontmatter `model` field, in either of its two spellings.
 *
 * A scalar is the agent's one model. A list is an ordered offer whose
 * first entry is the default, so a person can pick another from their
 * editor and can never pick one the file did not list. A list of one is
 * valid and offers nothing, which is the same observable result as the
 * scalar: the two spellings differ only in intent.
 *
 * Claude's aliases map onto pinned ids; `inherit` maps to nothing at
 * all, which is exactly right here because an agent that sets no model
 * already picks up `agentPlugin({ defaultOptions: { model } })` at
 * dispatch. Inside a list `inherit` is refused: a list is a set of
 * choices, and "whatever the context happens to default to" is not one
 * the editor could label or the record could store.
 *
 * @internal
 */
function resolveModelField(value: unknown, source: string): ResolvedModelField {
  if (value === undefined) return {};
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw rcError("RC5003", undefined, {
        message: `Markdown file "${source}": frontmatter "model" is an empty list. Remove the key, or list at least one model.`,
      });
    }
    const models: LlmModelId[] = [];
    value.forEach((entry: unknown, index: number) => {
      if (entry === "inherit") {
        throw rcError("RC5003", undefined, {
          message: `Markdown file "${source}": frontmatter "model" entry ${index} is "inherit", which names no model and so cannot be offered as a choice. Use the scalar form ("model: inherit") to take the context default, or list real models.`,
        });
      }
      models.push(resolveModelEntry(entry, source, index));
    });
    // The first entry is the default, and the whole list is what the
    // agent offers. Duplicates are the author's business: they render as
    // two identical choices rather than as an error.
    return { model: models[0]!, models };
  }
  if (value === "inherit") return {};
  return { model: resolveModelEntry(value, source, undefined) };
}

/**
 * Resolve one `model` value. `index` names the list position in the
 * error when the value came from a list, so a bad entry among five is
 * findable without counting.
 *
 * @internal
 */
function resolveModelEntry(
  value: unknown,
  source: string,
  index: number | undefined,
): LlmModelId {
  const at = index === undefined ? "" : ` entry ${index}`;
  if (typeof value !== "string") {
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": frontmatter "model"${at} must be a string of the form "provider:model" (e.g. "anthropic:claude-sonnet-4-6").`,
    });
  }
  // `Object.hasOwn` rather than a bare lookup: frontmatter is
  // file-controlled, and `model: constructor` would otherwise resolve
  // to a function off Object.prototype and be returned as a model id.
  const alias = Object.hasOwn(MODEL_ALIASES, value)
    ? MODEL_ALIASES[value]
    : undefined;
  if (alias !== undefined) return alias;
  if (!value.includes(":")) {
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": frontmatter "model"${at} ("${value}") is neither a known alias (${Object.keys(MODEL_ALIASES).sort().join(", ")}, inherit) nor a full "provider:model" reference.`,
    });
  }
  return value as LlmModelId;
}

/**
 * Resolve the frontmatter `reasoning` field, in either of its two
 * spellings. Same contract as `model`: a scalar is the level the agent
 * thinks at, a list is an ordered offer whose first entry is the default.
 *
 * @internal
 */
function resolveReasoningField(
  value: unknown,
  source: string,
): { reasoning?: LlmReasoningEffort; reasoningLevels?: LlmReasoningEffort[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    const level = optionalEnum(value, "reasoning", source, REASONING_LEVELS);
    return level === undefined ? {} : { reasoning: level };
  }
  if (value.length === 0) {
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": frontmatter "reasoning" is an empty list. Remove the key, or list at least one level.`,
    });
  }
  const levels = value.map((entry: unknown, index: number) => {
    if (
      typeof entry !== "string" ||
      !REASONING_LEVELS.includes(entry as LlmReasoningEffort)
    ) {
      throw rcError("RC5003", undefined, {
        message: `Markdown file "${source}": frontmatter "reasoning" entry ${index} must be one of: ${REASONING_LEVELS.join(", ")}.`,
      });
    }
    return entry as LlmReasoningEffort;
  });
  return { reasoning: levels[0]!, reasoningLevels: levels };
}

/**
 * Read the sampling block off frontmatter onto the agent. Each field is
 * validated for its own shape, so a typo lands as an RC5003 naming the field
 * at load rather than as a value the provider refuses mid-dispatch.
 */
function applySampling(
  agent: AgentRegisteredOptions,
  frontmatter: Record<string, unknown>,
  source: string,
): void {
  const temperature = optionalNumber(
    frontmatter["temperature"],
    "temperature",
    source,
  );
  if (temperature !== undefined) agent.temperature = temperature;
  const maxTokens = optionalPositiveInt(
    frontmatter["maxTokens"],
    "maxTokens",
    source,
  );
  if (maxTokens !== undefined) agent.maxTokens = maxTokens;
  const topP = optionalNumber(frontmatter["topP"], "topP", source);
  if (topP !== undefined) agent.topP = topP;
  const frequencyPenalty = optionalNumber(
    frontmatter["frequencyPenalty"],
    "frequencyPenalty",
    source,
  );
  if (frequencyPenalty !== undefined) {
    agent.frequencyPenalty = frequencyPenalty;
  }
  const presencePenalty = optionalNumber(
    frontmatter["presencePenalty"],
    "presencePenalty",
    source,
  );
  if (presencePenalty !== undefined) agent.presencePenalty = presencePenalty;
  const { reasoning, reasoningLevels } = resolveReasoningField(
    frontmatter["reasoning"],
    source,
  );
  if (reasoning !== undefined) agent.reasoning = reasoning;
  if (reasoningLevels !== undefined) agent.reasoningLevels = reasoningLevels;
  const providerOptions = optionalNestedRecord(
    frontmatter["providerOptions"],
    "providerOptions",
    source,
  );
  if (providerOptions !== undefined) agent.providerOptions = providerOptions;
}

/**
 * Convert a parsed markdown file into an `AgentRegisteredOptions`.
 * Identity comes from the frontmatter `name` field alone: the filename
 * and the directory path are grouping, not identity, which is what
 * lets an existing Claude Code `agents/` tree load unmodified. The one
 * exception is a bundle (`<name>/AGENT.md`), where the directory is
 * the agent's home and a mismatch would make the tree unreadable.
 *
 * Throws on unsupported frontmatter fields and on an empty body so an
 * agent never lands with a hollow system prompt.
 *
 * @internal
 */
function toAgent(doc: ParsedMarkdown): LoadedAgentFile {
  const { frontmatter, body, path: source } = doc;
  // Validate `name` before the key sweep: it is the override map's key,
  // so the "supply it via the override map" hint below would otherwise
  // have to guess one and send the author to a key that map rejects.
  const name = requireString(frontmatter["name"], "name", source);
  for (const key of Object.keys(frontmatter)) {
    if (OVERRIDE_ONLY_AGENT_KEYS.has(key)) {
      throw rcError("RC5003", undefined, {
        message: `Markdown file "${source}": frontmatter field "${key}" is override-only; YAML cannot express its value. Supply it via the override map instead: agents(path, { ${JSON.stringify(name)}: { ${key}: ... } }).`,
      });
    }
    if (!SUPPORTED_AGENT_KEYS.has(key)) {
      defaultLogger().warn(
        `Markdown file "${source}": frontmatter field "${key}" is not supported and was ignored. Supported fields: ${[...SUPPORTED_AGENT_KEYS].sort().join(", ")}.`,
      );
    }
  }
  if (doc.bundleDirectory !== undefined && name !== doc.filename) {
    throw rcError("RC5003", undefined, {
      message: `Agent bundle "${doc.bundleDirectory}": frontmatter "name" ("${name}") in ${AGENT_BUNDLE_FILENAME} must match the bundle directory name ("${doc.filename}"). Rename one or the other.`,
    });
  }
  const description = requireString(
    frontmatter["description"],
    "description",
    source,
  );
  if (body.trim() === "") {
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": agent body is empty. The body becomes the agent's system prompt; an empty system prompt is rejected at dispatch.`,
    });
  }
  const { model, models } = resolveModelField(frontmatter["model"], source);
  const maxTurns = optionalPositiveInt(
    frontmatter["maxTurns"],
    "maxTurns",
    source,
  );
  const toolRefs = optionalToolRefs(frontmatter["tools"], "tools", source);
  const disallowed =
    optionalToolRefs(
      frontmatter["disallowedTools"],
      "disallowedTools",
      source,
    ) ?? [];
  if (disallowed.length > 0 && toolRefs === undefined) {
    // Fail loud rather than fail open. A per-agent list replaces the
    // context default outright rather than narrowing it, so a deny with
    // no allow cannot be honoured, and an agent that inherits the very
    // tools its file denies is the worst possible reading of the file.
    throw rcError("RC5003", undefined, {
      message: `Markdown file "${source}": "disallowedTools" is set but "tools" is not, and a deny list alone cannot be honoured: a per-agent tool list replaces the context default outright rather than narrowing it, so this agent would inherit the very tools it denies. List the tools this agent may use in "tools", or drop "disallowedTools". Honouring a deny list against inherited defaults was considered and declined: Routecraft's tool model is whitelist-only, and a deny list would silently grow every time the context's default toolset did. See routecraftjs/routecraft#583.`,
    });
  }
  // Frontmatter carries only the boolean form; the function-renderer
  // form is a closure YAML cannot express and is supplied via the
  // override map or agentPlugin({ defaultOptions }).
  const principal = optionalBoolean(
    frontmatter["principal"],
    "principal",
    source,
  );
  const skillRefs = optionalSkillRefs(frontmatter["skills"], source);
  const agent: AgentRegisteredOptions = {
    description,
    system: body,
  };
  if (model !== undefined) agent.model = model;
  if (models !== undefined) agent.models = models;
  if (maxTurns !== undefined) agent.maxTurns = maxTurns;
  applySampling(agent, frontmatter, source);
  if (toolRefs !== undefined)
    agent.tools = toolSelection(toolRefs, disallowed, source);
  if (principal !== undefined) agent.principal = principal;
  const loaded: LoadedAgentFile = { name, agent, source };
  if (doc.bundleDirectory !== undefined)
    loaded.bundleDirectory = doc.bundleDirectory;
  if (skillRefs !== undefined) loaded.skills = skillRefs;
  return loaded;
}

/**
 * Apply caller-supplied overrides on top of the agent loaded from
 * markdown. Replaces, never extends: an explicit `tools` override
 * replaces the markdown's tool list entirely (matches the
 * agent-level tool inheritance contract).
 *
 * @internal
 */
function applyOverride(
  agent: AgentRegisteredOptions,
  override: AgentMarkdownOverride | undefined,
): AgentRegisteredOptions {
  if (!override) return agent;
  const out: AgentRegisteredOptions = { ...agent };
  if (override.description !== undefined)
    out.description = override.description;
  if (override.model !== undefined) out.model = override.model;
  if (override.models !== undefined) out.models = override.models;
  if (override.reasoning !== undefined) out.reasoning = override.reasoning;
  if (override.reasoningLevels !== undefined) {
    out.reasoningLevels = override.reasoningLevels;
  }
  if (override.maxTurns !== undefined) out.maxTurns = override.maxTurns;
  if (override.tools !== undefined) out.tools = override.tools;
  if (override.principal !== undefined) out.principal = override.principal;
  if (override.blocks !== undefined) out.blocks = override.blocks;
  if (override.output !== undefined) out.output = override.output;
  if (override.system !== undefined) out.system = override.system;
  return out;
}

/**
 * Walk an agent markdown file or directory and return one entry per
 * agent found, in path order, with the source location attached.
 *
 * This is the layout rule for `agents/`, and it lives here rather than
 * in the CLI so a programmatic caller and `craft start` walk the tree
 * the same way. See {@link agents} for the frontmatter contract.
 *
 * @internal
 */
export async function loadAgentFiles(path: string): Promise<LoadedAgentFile[]> {
  const docs = await readMarkdownSource(path, {
    sentinelFilename: AGENT_BUNDLE_FILENAME,
    recursive: true,
    reservedDirectories: AGENT_RESERVED_DIRECTORIES,
  });
  const out: LoadedAgentFile[] = [];
  const seen = new Map<string, string>();
  for (const doc of docs) {
    const loaded = toAgent(doc);
    const prior = seen.get(loaded.name);
    if (prior !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `agents("${path}"): duplicate agent name "${loaded.name}" declared in both "${prior}" and "${loaded.source}". Agent identity comes from the frontmatter "name" field, so two files anywhere in the tree cannot share one; rename or remove one.`,
      });
    }
    seen.set(loaded.name, loaded.source);
    out.push(loaded);
  }
  return out;
}

/**
 * Load agents from a markdown file or directory.
 *
 * A directory is walked recursively, matching Claude Code's
 * `.claude/agents/` convention, so an existing tree drops in
 * unmodified. Three layout rules apply:
 *
 * - **Flat file.** Any `.md` file, at any depth, is one agent.
 *   Identity is the frontmatter `name`; the filename and the
 *   directories above it are grouping and carry no identity.
 * - **Bundle.** A directory holding `AGENT.md` is exactly one agent
 *   and is not descended into for further agents. This is the one
 *   place the relaxed filename rule does not apply: the frontmatter
 *   `name` must match the bundle directory name, because the
 *   directory is the agent's home.
 * - **Reserved.** A directory named `skills` is never scanned for
 *   agents at any depth. It belongs to the enclosing bundle and is
 *   loaded by `skills()`.
 *
 * A single `.md` path loads that one file. Duplicate `name` values
 * anywhere in the tree throw `RC5003` naming both files, rather than
 * one definition silently shadowing the other.
 *
 * Frontmatter mirrors a deliberately narrow subset of Claude's
 * subagent schema:
 *
 * | Field              | Required | Maps to                                     |
 * | ------------------ | -------- | ------------------------------------------- |
 * | `name`             | yes      | record key + agent id                       |
 * | `description`      | yes      | `AgentRegisteredOptions.description`        |
 * | `model`            | no       | `AgentRegisteredOptions.model`, and          |
 * |                    |          | `.models` in the list form (see below)      |
 * | `maxTurns`         | no       | `AgentRegisteredOptions.maxTurns`           |
 * | `tools`            | no       | `tools(stringArray)`                        |
 * | `disallowedTools`  | no       | removals from this agent's own `tools`      |
 * | `principal`        | no       | `AgentRegisteredOptions.principal`          |
 * |                    |          | (boolean only; renderer via override)       |
 * | `skills`           | no       | declaration consumed by `craft start`;      |
 * |                    |          | a ref string or `{ ref, mode }` per entry   |
 * | `temperature`      | no       | `AgentRegisteredOptions.temperature`        |
 * | `maxTokens`        | no       | `AgentRegisteredOptions.maxTokens`          |
 * | `topP`             | no       | `AgentRegisteredOptions.topP`               |
 * | `frequencyPenalty` | no       | `AgentRegisteredOptions.frequencyPenalty`   |
 * | `presencePenalty`  | no       | `AgentRegisteredOptions.presencePenalty`    |
 * | `reasoning`        | no       | `AgentRegisteredOptions.reasoning`, and     |
 * |                    |          | `.reasoningLevels` in the list form          |
 * | `providerOptions`  | no       | `AgentRegisteredOptions.providerOptions`    |
 *
 * `model` accepts Claude's aliases (`opus`, `sonnet`, `haiku`) and
 * `inherit` as well as the full `provider:model` form; an alias resolves
 * to a pinned id and `inherit` leaves the model to
 * `agentPlugin({ defaultOptions: { model } })` at dispatch.
 *
 * `model` and `reasoning` each accept one value or an ordered list. A
 * list is what the agent OFFERS, first entry the default, and a caller on
 * a protocol surface that carries the notion may pick another entry for
 * their own conversation and can never pick anything else. A list of one
 * offers nothing, so it is observably a scalar and the two spellings
 * differ only in intent. `inherit` is not a list entry: it names no model
 * and so cannot be a choice.
 *
 * ```yaml
 * model: [sonnet, opus, "anthropic:claude-haiku-4-5"]
 * reasoning: [medium, high, none]
 * ```
 *
 * Body of the file becomes `system`. Other Claude subagent fields
 * (`permissionMode`, `mcpServers`, `hooks`, `memory`, `background`,
 * `isolation`, `color`, `initialPrompt`, ...) are ignored with one
 * warning each and will land in follow-up stories as the runtime gains
 * the underlying features. Claude's own `effort` is among them: this
 * loader spells the same idea `reasoning`, which IS read, so a file
 * carrying `effort` is warned about and its thinking level comes from
 * `reasoning` or from the context default. Tolerating unknown keys is
 * the point: an unchanged `.claude/agents/` tree has to boot, and a key
 * this runtime has not implemented yet is not a mistake in the file.
 *
 * `skills` entries are ref strings or `{ ref, mode }` mappings, where
 * `mode: inject` puts the whole body of every skill under that ref in
 * the system prompt instead of the progressive name and description:
 *
 * ```yaml
 * skills:
 *   - npm:@acme/engineering-skills                  # progressive
 *   - { ref: ../skills/trust-rules, mode: inject }  # always in the prompt
 * ```
 *
 * The list is validated and otherwise passed through: resolving a ref
 * into blocks needs the house skill folder and the bundle folder,
 * neither of which this loader is given. A direct `agents()` call
 * therefore records the declaration and loads no skills from it;
 * `craft start` is what resolves and composes it. Attach skills
 * yourself with the `blocks` override when calling `agents()` by hand.
 *
 * Pass `overrides` keyed by agent name to replace any of
 * `description` / `model` / `models` / `reasoning` / `reasoningLevels` /
 * `maxTurns` / `tools` / `blocks` / `principal` / `output` / `system`
 * per agent without editing the markdown source. `blocks` and `output`
 * are override-only because YAML cannot express the function-form
 * resolvers a block may carry, nor a Standard Schema (a live object with
 * a `validate` function).
 *
 * Returns a `Record<name, AgentRegisteredOptions>` ready to spread
 * into `agentPlugin({ agents: agents("./agents") })`.
 *
 * @example
 * ```ts
 * agentPlugin({
 *   agents: agents("./agents", {
 *     researcher: { maxTurns: 30 },
 *   }),
 * });
 * ```
 */
export async function agents(
  path: string,
  overrides: Record<string, AgentMarkdownOverride> = {},
): Promise<Record<string, AgentRegisteredOptions>> {
  // Null-prototype map so a frontmatter `name` like `__proto__` or
  // `toString` cannot collide with Object.prototype (the `in` check
  // below would otherwise pass for keys that were never loaded, and
  // an assignment to `__proto__` would mutate the prototype).
  const out = Object.create(null) as Record<string, AgentRegisteredOptions>;
  for (const loaded of await loadAgentFiles(path)) {
    if (loaded.skills !== undefined) {
      // Debug rather than warn, and unconditional. This call never
      // resolves the key, but a config that calls agents() and then
      // boots under the project runtime does get it resolved moments
      // later, so warning here would cry wolf on the common path. An
      // override is no signal either way: it may set blocks that have
      // nothing to do with the declared skills.
      defaultLogger().debug(
        `Markdown file "${loaded.source}": frontmatter "skills" needs the house and bundle folders to resolve, which agents() is not given, so this call did not load it. The project runtime resolves it; from a direct agents() call, attach skills with the "blocks" override.`,
      );
    }
    const resolved = applyOverride(loaded.agent, overrides[loaded.name]);
    // The file and an override can each supply half a choice list, so the
    // pair is checked after they are merged rather than in the reader.
    validateAdvertisedChoices(
      `agents("${path}"): agent "${loaded.name}"`,
      resolved,
    );
    out[loaded.name] = resolved;
  }
  for (const name of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(out, name)) {
      throw rcError("RC5003", undefined, {
        message: `agents("${path}"): override for "${name}" but no agent with that name was loaded from disk.`,
      });
    }
  }
  return out;
}
