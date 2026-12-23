/**
 * Rendering for `craft exec` and the `craft ops` family.
 *
 * Three formats, one meaning each. `pretty` is the default because the
 * commands are read by a person at a terminal far more often than they are
 * piped; `json` is the whole structured answer for a script; `raw` is the
 * bare payload with no envelope, so `craft exec greet --name=x | jq` works
 * without the caller unwrapping anything first.
 */

import type {
  ArgvRouteHelp,
  CallerRefusal,
  HealthComponent,
  HealthReport,
  RouteHealthReport,
  OpsDeferralSummary,
  OpsExchangeDetail,
  OpsExchangePage,
  OpsDispatchOutcome,
  OpsPage,
  OpsRouteDetail,
  OpsRouteSummary,
} from "@routecraft/routecraft";
import type { OutputFormat } from "./settings.js";
import { isRecord } from "./util.js";

/** Serialise a whole structured answer. */
export function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * The bare payload for `raw`.
 *
 * A string is printed as itself rather than as a quoted JSON string: the
 * point of `raw` is that the next program in the pipe reads the value, and
 * a shell reading `"hello"` with the quotes has to strip them.
 */
export function asRaw(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Render a dispatch outcome. */
export function renderDispatch(
  outcome: OpsDispatchOutcome,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(outcome);
  if (format === "raw") {
    if (outcome.outcome === "completed") return asRaw(outcome.body);
    if (outcome.outcome === "deferred") return asJson(outcome.deferral);
    return asRaw(outcome.message);
  }

  if (outcome.outcome === "completed") return prettyValue(outcome.body);
  if (outcome.outcome === "dropped") {
    // Named as a drop rather than a failure. A filter said no and there is
    // no response body, which is a different thing to go and look at from a
    // step that broke.
    return `Dropped: the route filtered this exchange out before it produced a result.\n${outcome.message}`;
  }

  const { deferral } = outcome;
  const lines = [
    "Deferred: the route deferred this exchange and will finish it when it is resumed.",
    ...(deferral.message !== undefined
      ? [`  message     ${deferral.message}`]
      : []),
    ...(deferral.url !== undefined ? [`  url         ${deferral.url}`] : []),
    `  deferral    ${deferral.deferralId}`,
    `  token       ${deferral.token}`,
  ];
  if (deferral.expiresAt !== undefined) {
    lines.push(`  expires     ${deferral.expiresAt}`);
  }
  lines.push(
    "",
    "Resume it through the route the app exposes for that; the token is single-use and the framework mints no resume door of its own.",
  );
  return lines.join("\n");
}

/**
 * Render `craft run <file> --help` for a file with several `argv()`
 * routes: the routes to choose from, since no single one was named.
 */
export function renderArgvRoutes(
  routes: readonly ArgvRouteHelp[],
  format: OutputFormat,
): string {
  if (format === "json") return asJson(routes);
  if (format === "raw") return routes.map((route) => route.id).join("\n");
  return [
    "Usage: craft run <file> <route> [--field=value ...]",
    "       craft run <file> <route> --help",
    "",
    "Routes:",
    indent(
      table(
        ["ROUTE", ""],
        routes.map((route) => [
          route.id,
          route.title ?? route.description ?? "",
        ]),
      ),
    ),
  ].join("\n");
}

/**
 * Render `craft run <file> --help`: how to call the route, and the fields
 * its `.input()` body accepts, each with its type, whether it is required
 * and its description.
 */
export function renderArgvHelp(
  route: ArgvRouteHelp,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(route);
  if (format === "raw") return asJson(route.input ?? {});
  const lines = [
    "Usage: craft run <file> [route] [--field=value ...]",
    "       echo '<json>' | craft run <file> [route]",
    "",
    `Route: ${route.id}`,
  ];
  if (route.title !== undefined) lines.push(route.title);
  if (route.description !== undefined) lines.push("", route.description);
  lines.push("", "Input:");
  const fields = inputFields(route.input);
  if (fields === undefined) {
    lines.push(
      route.input === undefined
        ? "  The route declares no .input() schema; any fields are passed through."
        : `  Not a flat object, so pass it as JSON on stdin:\n${indent(indent(asJson(route.input)))}`,
    );
  } else if (fields.length === 0) {
    lines.push("  No fields.");
  } else {
    lines.push(
      indent(
        table(
          ["FIELD", "TYPE", "REQUIRED", ""],
          fields.map((field) => [
            `--${field.name}`,
            field.type,
            field.required ? "yes" : "no",
            field.description ?? "",
          ]),
        ),
      ),
    );
  }
  lines.push(
    "",
    "Runner options (after the file):",
    "  --help             Print this help",
    "  --format <format>  pretty (default), json, or raw",
    "",
    "Values arrive as strings; pipe JSON on stdin for numbers, booleans or nested input.",
  );
  return lines.join("\n");
}

interface InputField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

/** The fields of an object JSON Schema, or `undefined` for any other shape. */
function inputFields(schema: unknown): InputField[] | undefined {
  if (!isRecord(schema) || !isRecord(schema["properties"])) return undefined;
  const required = new Set(
    Array.isArray(schema["required"]) ? schema["required"] : [],
  );
  return Object.entries(schema["properties"]).map(([name, property]) => {
    const description = isRecord(property)
      ? property["description"]
      : undefined;
    return {
      name,
      type: typeOf(property),
      required: required.has(name),
      ...(typeof description === "string" ? { description } : {}),
    };
  });
}

/** A short type label for one JSON Schema property. */
function typeOf(property: unknown): string {
  if (!isRecord(property)) return "any";
  if (Array.isArray(property["enum"])) {
    return property["enum"].map((value) => JSON.stringify(value)).join(" | ");
  }
  if ("const" in property) return JSON.stringify(property["const"]);
  const type = property["type"];
  if (typeof type === "string") {
    if (type === "array") {
      const items = property["items"];
      const item = typeOf(items);
      return isUnion(items) ? `(${item})[]` : `${item}[]`;
    }
    return type;
  }
  if (Array.isArray(type)) return type.join(" | ");
  for (const key of ["anyOf", "oneOf"]) {
    const arms = property[key];
    if (Array.isArray(arms)) return arms.map(typeOf).join(" | ");
  }
  return "any";
}

/** Whether `typeOf` renders the property as several alternatives. */
function isUnion(property: unknown): boolean {
  if (!isRecord(property)) return false;
  if (Array.isArray(property["enum"])) return property["enum"].length > 1;
  if ("const" in property || typeof property["type"] === "string") return false;
  if (Array.isArray(property["type"])) return property["type"].length > 1;
  return ["anyOf", "oneOf"].some((key) => {
    const arms = property[key];
    return Array.isArray(arms) && arms.length > 1;
  });
}

/**
 * Render a refusal of what the caller sent or who it is, phrased as the
 * thing to change where there is one.
 */
export function renderRefusal(refusal: CallerRefusal): string {
  switch (refusal.kind) {
    case "input": {
      const lines = [
        `The ${refusal.in} did not match the route's .input() schema:`,
        ...refusal.issues.map(
          (issue) =>
            `  - ${issue.path === undefined ? "" : `${issue.path}: `}${issue.message}`,
        ),
      ];
      if (refusal.omitted > 0) {
        lines.push(`  (${String(refusal.omitted)} more)`);
      }
      lines.push("", "See what it accepts with: craft run <file> --help");
      return lines.join("\n");
    }
    case "insufficient_scope": {
      const wanted = refusal.scopes.join(", ");
      return `Refused: the route needs ${refusal.anyOf ? "one of the scopes" : "the scope(s)"} ${wanted}, which the principal does not hold.`;
    }
    case "insufficient_permissions":
      return "Refused: the route's .authorize() does not permit the principal.";
    case "expired":
      return "Refused: the identity expired while the route ran.";
    case "unauthenticated":
      return "Refused: the route needs an identity it was not given.";
    case "refused":
      return `Refused: ${refusal.reason}`;
    case "rate_limited":
      return `Refused: the route's rate limit is exceeded; retry after ${String(Math.max(1, Math.ceil(refusal.retryAfterMs / 1000)))}s.`;
  }
}

/** Render the route collection. */
export function renderRoutes(
  routes: readonly OpsRouteSummary[],
  format: OutputFormat,
): string {
  if (format === "json") return asJson({ items: routes });
  if (format === "raw") {
    return routes.map((route) => route.id).join("\n");
  }
  if (routes.length === 0) return "No routes.";

  // The ENABLED column only appears when something is actually disabled.
  // On the common all-enabled listing it would be a column of "yes".
  const anyDisabled = routes.some((route) => route.enabled === false);
  const rows = routes.map((route) => [
    route.id,
    route.dispatchable ? "yes" : "no",
    ...(anyDisabled ? [route.enabled ? "yes" : "no"] : []),
    route.sources.join(", "),
    route.title ?? route.description ?? "",
  ]);
  return table(
    [
      "ROUTE",
      "DISPATCHABLE",
      ...(anyDisabled ? ["ENABLED"] : []),
      "SOURCES",
      "",
    ],
    rows,
  );
}

/**
 * Render a page of deferrals.
 *
 * A page rather than a listing: an instance can hold every exchange it
 * ever deferred, so the answer says how to ask for the next screen
 * instead of pretending the first one is all of it.
 */
export function renderDeferrals(
  page: OpsPage<OpsDeferralSummary>,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(page);
  if (format === "raw") {
    return page.items.map((deferral) => deferral.id).join("\n");
  }
  // Phrased against the query rather than the instance: this page is
  // already narrowed by `--state` and `--route`, and "nothing is deferred"
  // would report an empty settled history as an idle instance.
  if (page.items.length === 0) return "No deferrals match.";

  const rows = page.items.map((deferral) => [
    deferral.id,
    deferral.routeId,
    // What it waits for, or what it was waiting for and how that ended.
    // One column because they are one question asked at two moments, and
    // splitting them would leave whichever half does not apply blank on
    // every row.
    deferral.state === "waiting"
      ? deferral.claimed
        ? `${deferral.waitingFor} (claimed)`
        : deferral.waitingFor
      : (deferral.outcome?.kind ?? "settled"),
    deferral.deferredAt,
    deferral.expiresAt ?? "",
  ]);
  const listing = table(
    ["DEFERRAL", "ROUTE", "WAITING FOR", "DEFERRED", "EXPIRES"],
    rows,
  );
  return page.nextCursor === undefined
    ? listing
    : `${listing}\n\nMore: --after ${page.nextCursor}`;
}

/** Render one deferral. */
export function renderDeferral(
  deferral: OpsDeferralSummary,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(deferral);
  // The whole record, not the id: describing one deferral is asked with the
  // id in hand, so answering with it back says nothing the caller did not
  // already type.
  if (format === "raw") return asRaw(deferral);
  const lines = [
    `  deferral    ${deferral.id}`,
    `  route       ${deferral.routeId}`,
    `  state       ${deferral.state}`,
    `  waiting for ${deferral.waitingFor}`,
    `  claimed     ${deferral.claimed ? "yes" : "no"}`,
    `  deferred    ${deferral.deferredAt}`,
  ];
  if (deferral.expiresAt !== undefined) {
    lines.push(`  expires     ${deferral.expiresAt}`);
  }
  if (deferral.outcome !== undefined) {
    lines.push(
      `  outcome     ${deferral.outcome.kind} at ${deferral.outcome.at}`,
    );
    if (deferral.outcome.reason !== undefined) {
      lines.push(`  reason      ${deferral.outcome.reason}`);
    }
    if (deferral.outcome.by !== undefined) {
      lines.push(`  resumed by  ${deferral.outcome.by.subject}`);
    }
  }
  return lines.join("\n");
}

/** Render a page of recorded exchanges, naming the cursor for the next. */
export function renderExchanges(
  page: OpsExchangePage,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(page);
  if (format === "raw") return page.items.map(({ id }) => id).join("\n");
  if (page.items.length === 0) return "No exchanges match.";
  const listing = table(
    ["EXCHANGE", "ROUTE", "STATUS", "STARTED", "DURATION", "ERROR"],
    page.items.map((exchange) => [
      exchange.id,
      exchange.routeId,
      exchange.status,
      exchange.startedAt,
      took(exchange.durationMs),
      exchange.errorCode ?? "",
    ]),
  );
  return page.nextCursor === undefined
    ? listing
    : `${listing}\n\nMore: --after ${page.nextCursor}`;
}

/** Render one recorded exchange with its steps. */
export function renderExchange(
  exchange: OpsExchangeDetail,
  format: OutputFormat,
): string {
  if (format === "json") return asJson(exchange);
  if (format === "raw") return asRaw(exchange);
  const fields: Array<[string, string | null]> = [
    ["exchange", exchange.id],
    ["route", exchange.routeId],
    ["status", exchange.status],
    ["started", exchange.startedAt],
    ["ended", exchange.completedAt],
    ["duration", took(exchange.durationMs) || null],
    ["journey", exchange.correlationId],
    ["caused by", exchange.causationId],
    ["ran as", exchange.principal?.subject ?? null],
    ["actor", exchange.principal?.actor ?? null],
    ["deferral", exchange.deferralId],
    ["tags", exchange.tags.join(", ") || null],
    [
      "error",
      [exchange.errorCode, exchange.error].filter(Boolean).join(" ") || null,
    ],
  ];
  const lines = fields.flatMap(([name, value]) =>
    value === null ? [] : [`  ${name.padEnd(11)} ${value}`],
  );
  if (exchange.steps.length === 0) return lines.join("\n");
  const steps = table(
    ["STEP", "OPERATION", "ADAPTER", "OUTCOME", "AFTER", "DURATION", "ATTEMPT"],
    exchange.steps.map((step) => [
      String(step.index),
      step.operation,
      step.adapter ?? "",
      step.outcome,
      took(step.offsetMs),
      took(step.durationMs),
      String(step.attempt),
    ]),
  );
  return `${lines.join("\n")}\n\n${steps}`;
}

/** A length of time in the unit it reads best in; blank when it has none yet. */
function took(ms: number | null): string {
  if (ms === null) return "";
  return ms < 1000
    ? `${String(Math.round(ms))}ms`
    : `${(ms / 1000).toFixed(1)}s`;
}

/** Render one route, optionally alongside its health component. */
export function renderRouteDetail(
  route: OpsRouteDetail | undefined,
  health: HealthComponent | undefined,
  format: OutputFormat,
  view: ViewNote,
): string {
  const combined = {
    ...(route !== undefined ? { definition: route } : {}),
    ...(health !== undefined ? { health } : {}),
  };
  if (format === "json") return asJson(combined);
  if (format === "raw") return asJson(combined);

  const lines: string[] = [];
  if (route !== undefined) {
    lines.push(`Route        ${route.id}`);
    if (route.title !== undefined) lines.push(`Title        ${route.title}`);
    if (route.description !== undefined) {
      lines.push(`Description  ${route.description}`);
    }
    lines.push(`Dispatchable ${route.dispatchable ? "yes" : "no"}`);
    lines.push(`Enabled      ${route.enabled ? "yes" : "no"}`);
    lines.push(`Sources      ${route.sources.join(", ")}`);
    if (route.requiresPrincipal) {
      lines.push(`Authorize    route entry requires a principal`);
    }
    if (route.tags !== undefined) {
      lines.push(`Tags         ${route.tags.join(", ")}`);
    }
    if (route.input?.body !== undefined) {
      lines.push("", "Input schema", indent(asJson(route.input.body)));
    }
  }
  if (health !== undefined) {
    if (lines.length > 0) lines.push("");
    lines.push("Health", indent(renderComponent(health)));
  }
  lines.push("", viewNote(view));
  return lines.join("\n");
}

/** Render a health report. */
export function renderReport(
  report: HealthReport,
  format: OutputFormat,
  view: ViewNote,
): string {
  if (format === "json") return asJson(report);
  if (format === "raw") return report.status;

  const lines = [
    `Status   ${report.status}`,
    `View     ${report.view}`,
    "",
    `context  ${componentLine(report.context)}`,
  ];
  const indicators = Object.entries(report.indicators);
  if (indicators.length > 0) {
    lines.push("", "Indicators");
    for (const [name, component] of indicators) {
      lines.push(`  ${name}  ${componentLine(component)}`);
    }
  }
  lines.push("", viewNote(view));
  return lines.join("\n");
}

/** Render the per-route health view. */
export function renderRouteHealth(
  report: RouteHealthReport,
  format: OutputFormat,
  view: ViewNote,
): string {
  if (format === "json") return asJson(report);
  const entries = Object.entries(report.routes);
  if (format === "raw") {
    return entries.map(([id, c]) => `${id} ${c.status}`).join("\n");
  }
  if (entries.length === 0) return "No routes are tracked.";
  const lines = entries.map(
    ([id, component]) => `${id}  ${componentLine(component)}`,
  );
  lines.push("", viewNote(view));
  return lines.join("\n");
}

/** Render the indicator map lifted off the aggregate report. */
export function renderIndicators(
  indicators: Record<string, HealthComponent>,
  format: OutputFormat,
  view: ViewNote,
): string {
  if (format === "json") return asJson(indicators);
  if (format === "raw") {
    return Object.keys(indicators).join("\n");
  }
  const entries = Object.entries(indicators);
  if (entries.length === 0) return "No indicators are registered.";
  const lines = entries.map(
    ([name, component]) => `${name}  ${componentLine(component)}`,
  );
  lines.push(
    "",
    "Read from the indicators map on the health report; there is no separate indicator collection.",
    viewNote(view),
  );
  return lines.join("\n");
}

/** Render one health component. */
export function renderComponent(
  component: HealthComponent,
  format: OutputFormat = "pretty",
  view?: ViewNote,
): string {
  if (format === "json") return asJson(component);
  if (format === "raw") return component.status;
  const lines = [componentLine(component)];
  if (view !== undefined) lines.push("", viewNote(view));
  return lines.join("\n");
}

function componentLine(component: HealthComponent): string {
  const parts = [component.status, `(${component.domain})`];
  if (component.ageMs !== undefined) {
    parts.push(`age ${String(component.ageMs)}ms`);
  }
  if (component.details !== undefined) {
    const details = Object.entries(component.details)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ");
    if (details.length > 0) parts.push(details);
  }
  return parts.join(" ");
}

/** Whether a credential was presented, so the reader knows which view this is. */
export type ViewNote = "authenticated" | "anonymous";

/**
 * Say which view the reader is looking at.
 *
 * The unauthenticated answer is a thinner answer, not an error, and the
 * difference is invisible from the output alone: a component says
 * `degraded` either way, and only the authenticated view says `degraded`
 * because a breaker is open. Rendering a status with no reason and no note
 * would leave an operator believing they had the whole picture.
 */
function viewNote(view: ViewNote): string {
  return view === "authenticated"
    ? "Authenticated view: per-component details included where the instance exposes them."
    : "Anonymous view: statuses only. Per-component details are withheld from callers with no credential; present one to see why a component is in the state it reports.";
}

function prettyValue(value: unknown): string {
  if (value === undefined) return "(no result body)";
  return typeof value === "string" ? value : asJson(value);
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

/** Fixed-width columns, padded to the widest cell. */
function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const render = (cells: string[]): string =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  return [render(headers), ...rows.map(render)].join("\n");
}
