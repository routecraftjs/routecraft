import type { HealthLedger } from "./state";
import { rcError } from "../../error";
import { port } from "../../kernel/port.ts";
import type { PortLookup } from "../../kernel/port.ts";
import type { Duration } from "../../shared/duration.ts";
import { assertIndicatorName } from "./indicator";
import type { FailureDomain, Health, OpsTier, OpsTiers } from "./types";

/**
 * An indicator another plugin contributes, without the app listing it.
 *
 * `defineIndicator` is the app's API: a handle declared in source and named
 * in `ops.indicators`. A plugin that watches a dependency the app never
 * wrote a line for (an MCP client, a queue)
 * has no such handle to hand the app, so it contributes the declaration
 * through {@link OPS} and reports through the function the contribution
 * returns. The ops plugin binds it to its ledger at start, and before that
 * a report is kept for replay, because health instrumentation must not be
 * able to fail the code it instruments.
 */
export interface ContributedIndicator {
  readonly name: string;
  readonly domain?: FailureDomain;
  readonly maxAge?: Duration;
  /**
   * Where reports go: the ledger's sink once the ops plugin bound the
   * indicator. Empty before that, and empty again after teardown.
   */
  readonly sinks: Set<(health: Health, reportedAt: number) => void>;
  /**
   * The most recent report, replayed to a ledger that binds after it was
   * made. A contributor whose start() ran before the ops plugin's would
   * otherwise have its first verdict lost, and a dependency unreachable at
   * boot would read as up until its next report.
   */
  last?: { health: Health; at: number };
}

/** What a plugin declares when it contributes an indicator. */
export type IndicatorContribution = Omit<
  ContributedIndicator,
  "sinks" | "last"
>;

/**
 * The operational surface, as other plugins reach it: the health ledger to
 * read, the ops mount and tiers that ops routes attach to, and the seam to
 * contribute indicators.
 * Provided by the ops plugin.
 *
 * A contributor declares `optional: [OPS]`, which orders the ops plugin
 * ahead of it, and contributes from its own `bind`.
 */
export interface OpsService {
  /**
   * The live health ledger, for surfaces that read health without going
   * through HTTP: a TUI, a console, the `/ops` endpoints themselves.
   */
  readonly health: HealthLedger;
  /**
   * The name of the http mount at `/ops`, which an ops route names in
   * `http({ mount })`. {@link opsRoute} reads it for you.
   */
  readonly mount: string;
  /**
   * A tier's configured value: `true`, a scope string, or `false` /
   * `undefined` when the tier is off.
   */
  tier(name: keyof OpsTiers): OpsTier | undefined;
  /**
   * List a capability scope in the `/ops` discovery document's
   * `scopes_supported`, once. {@link opsRoute} calls it for a scope-gated
   * capability; the document reads the list per request, so a scope added
   * after the mount is still listed.
   */
  advertiseScope(scope: string): void;
  /**
   * Record that an ops route offers the named tool under a tier, and answer
   * whether it is served: `ops.mcp` names it and the tier is a scope. An
   * open tier is never served as a tool, because the tool door is the MCP
   * server's listener, which the ops mount's network placement does not
   * guard. {@link opsRoute} calls it for every route that declares a tool,
   * registered or not, so the ops plugin can check `ops.mcp` at start.
   */
  offerTool(name: string, tier: OpsTier | undefined): boolean;
  /**
   * Contribute an indicator to the health report.
   *
   * @returns The function to report through. A report made before the ops
   *   plugin binds the indicator is kept and replayed into the ledger when
   *   it binds, at the time it was made.
   * @throws RC5053 on a malformed name, or a name another contributor took
   */
  contributeIndicator(
    definition: IndicatorContribution,
  ): (health: Health) => void;
}

/** The operational surface of an application. */
export const OPS = port<OpsService>("routecraft.ops@5");

/**
 * The contributions one ops plugin collects for one application.
 *
 * @internal Built by the ops plugin and provided as {@link OPS}.
 */
export class OpsContributions implements OpsService {
  readonly indicators = new Map<string, ContributedIndicator>();
  /**
   * What the `/ops` discovery document lists in `scopes_supported`: the tier
   * scopes, then each capability scope an ops route is gated on. Read at
   * request time, so a route registered after the mount is still listed.
   */
  readonly scopes: string[] = [];
  /** Every tool an ops route offered, served or not. */
  readonly offeredTools = new Set<string>();
  /** The offered tools whose tier is open, which are never served. */
  readonly openTools = new Set<string>();

  constructor(
    readonly health: HealthLedger,
    readonly mount: string,
    private readonly tiers: OpsTiers,
    private readonly mcp: boolean | readonly string[] = false,
  ) {}

  offerTool(name: string, tier: OpsTier | undefined): boolean {
    this.offeredTools.add(name);
    if (tier === true) this.openTools.add(name);
    if (typeof tier !== "string") return false;
    return (
      this.mcp === true || (Array.isArray(this.mcp) && this.mcp.includes(name))
    );
  }

  tier(name: keyof OpsTiers): OpsTier | undefined {
    return this.tiers[name];
  }

  advertiseScope(scope: string): void {
    if (!this.scopes.includes(scope)) this.scopes.push(scope);
  }

  contributeIndicator(
    definition: IndicatorContribution,
  ): (health: Health) => void {
    assertIndicatorName(definition.name, "contributeOpsIndicator");
    if (this.indicators.has(definition.name)) {
      throw rcError("RC5053", undefined, {
        message: `Indicator "${definition.name}" is already contributed on this context. One contributor per name.`,
      });
    }
    const entry: ContributedIndicator = { ...definition, sinks: new Set() };
    this.indicators.set(definition.name, entry);
    return (health) => {
      const at = Date.now();
      entry.last = { health, at };
      for (const sink of entry.sinks) sink(health, at);
    };
  }
}

/**
 * Contribute an indicator to the health report from a plugin's `bind`.
 *
 * Returns the function to report through. In an application with no ops
 * plugin a report goes nowhere; the plugin must declare `optional: [OPS]`
 * either way.
 *
 * @param c - The contributing plugin's context
 * @param definition - The indicator
 * @throws RC5053 on a malformed name, or a name another contributor took
 */
export function contributeOpsIndicator(
  c: PortLookup,
  definition: IndicatorContribution,
): (health: Health) => void {
  assertIndicatorName(definition.name, "contributeOpsIndicator");
  return c.lookup(OPS)?.contributeIndicator(definition) ?? (() => undefined);
}
