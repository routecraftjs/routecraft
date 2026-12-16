import type { StandardSchemaV1 } from "@standard-schema/spec";

/**
 * One argument of an ops read. A query string carries every value as text
 * and an MCP tool call carries JSON, so each kind accepts both and hands the
 * route one shape.
 *
 * @internal
 */
export type OpsInputField =
  | {
      readonly type: "string";
      readonly description: string;
      readonly maxLength?: number;
      readonly pattern?: string;
    }
  | {
      readonly type: "integer";
      readonly description: string;
      readonly minimum?: number;
      readonly maximum?: number;
    }
  | { readonly type: "boolean"; readonly description: string }
  | { readonly type: "time"; readonly description: string }
  | {
      readonly type: "enum";
      readonly description: string;
      readonly values: readonly string[];
    }
  | {
      readonly type: "strings";
      readonly description: string;
      readonly maxItems?: number;
      /** The values an item may take; any string when left out. */
      readonly values?: readonly string[];
    };

type FieldValue<F extends OpsInputField> = F extends { type: "integer" }
  ? number
  : F extends { type: "boolean" }
    ? boolean
    : F extends { type: "strings"; values: readonly (infer V)[] }
      ? V[]
      : F extends { type: "strings" }
        ? string[]
        : F extends { type: "enum"; values: readonly (infer V)[] }
          ? V
          : string;

/**
 * What a schema built by {@link opsInput} hands the route.
 *
 * @internal
 */
export type OpsInputOf<
  F extends Record<string, OpsInputField>,
  R extends keyof F,
> = { [K in R]: FieldValue<F[K]> } & {
  [K in Exclude<keyof F, R>]?: FieldValue<F[K]>;
};

type Issue = StandardSchemaV1.Issue;

/** A date and a time with its zone, the only form a time filter compares right as text. */
const ZONED_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** Whether a time is one the calendar has: `Date.parse` rolls the 30th of February over to March. */
function isZonedTime(raw: string): boolean {
  const match = ZONED_DATE_TIME.exec(raw);
  if (match === null || Number.isNaN(Date.parse(raw))) return false;
  const [year, month, day] = [match[1], match[2], match[3]].map(Number) as [
    number,
    number,
    number,
  ];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= days;
}

/** Read one field, or the issue that refuses it. */
function readField(
  field: OpsInputField,
  raw: unknown,
): { value: unknown } | { message: string } {
  if (field.type === "strings") {
    const list = typeof raw === "string" ? [raw] : raw;
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string")) {
      return { message: "must be a string or a list of strings" };
    }
    if (field.maxItems !== undefined && list.length > field.maxItems) {
      return { message: `must hold at most ${String(field.maxItems)} values` };
    }
    const values = field.values;
    if (values !== undefined && list.some((v) => !values.includes(v))) {
      return { message: `must each be one of ${values.join(", ")}` };
    }
    return { value: list };
  }
  if (Array.isArray(raw)) return { message: "must be given once" };
  switch (field.type) {
    case "string": {
      if (typeof raw !== "string") return { message: "must be a string" };
      if (field.maxLength !== undefined && raw.length > field.maxLength) {
        return {
          message: `must be at most ${String(field.maxLength)} characters`,
        };
      }
      if (field.pattern !== undefined && !new RegExp(field.pattern).test(raw)) {
        return { message: `must match ${field.pattern}` };
      }
      return { value: raw };
    }
    case "integer": {
      const value =
        typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : raw;
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return { message: "must be an integer" };
      }
      if (field.minimum !== undefined && value < field.minimum) {
        return { message: `must be at least ${String(field.minimum)}` };
      }
      if (field.maximum !== undefined && value > field.maximum) {
        return { message: `must be at most ${String(field.maximum)}` };
      }
      return { value };
    }
    case "boolean": {
      if (raw === true || raw === "true") return { value: true };
      if (raw === false || raw === "false") return { value: false };
      return { message: "must be true or false" };
    }
    case "time": {
      if (typeof raw !== "string" || !isZonedTime(raw)) {
        return {
          message: "must be an ISO 8601 date and time with a zone",
        };
      }
      return { value: raw };
    }
    case "enum": {
      if (typeof raw !== "string" || !field.values.includes(raw)) {
        return { message: `must be one of ${field.values.join(", ")}` };
      }
      return { value: raw };
    }
  }
}

/** The JSON Schema of one field, as an MCP client is shown it. */
function jsonSchemaOf(field: OpsInputField): Record<string, unknown> {
  const { description } = field;
  switch (field.type) {
    case "string":
      return {
        type: "string",
        description,
        ...(field.maxLength !== undefined
          ? { maxLength: field.maxLength }
          : {}),
        ...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
      };
    case "integer":
      return {
        type: "integer",
        description,
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
      };
    case "boolean":
      return { type: "boolean", description };
    case "time":
      return { type: "string", format: "date-time", description };
    case "enum":
      return { type: "string", enum: [...field.values], description };
    case "strings":
      return {
        type: "array",
        items:
          field.values !== undefined
            ? { type: "string", enum: [...field.values] }
            : { type: "string" },
        description,
        ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}),
      };
  }
}

/**
 * The input schema of an ops read: one Standard Schema that validates the
 * query string of the http door and the arguments of the MCP tool alike,
 * and renders the JSON Schema the tool advertises.
 *
 * A query string carries only text, so an integer or a boolean is read from
 * its text and a list from one value or several. A key the read does not
 * name is refused, so a misspelt filter fails instead of being ignored.
 *
 * @param fields - The arguments by name
 * @param required - The arguments a call must carry
 * @internal
 */
export function opsInput<
  const F extends Record<string, OpsInputField>,
  const R extends keyof F & string = never,
>(
  fields: F,
  required: readonly R[] = [],
): StandardSchemaV1<unknown, OpsInputOf<F, R>> {
  const schema = {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(fields).map(([name, field]) => [
        name,
        jsonSchemaOf(field),
      ]),
    ),
    ...(required.length > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
  };
  return {
    "~standard": {
      version: 1,
      vendor: "routecraft",
      validate(value) {
        const input = value ?? {};
        if (typeof input !== "object" || Array.isArray(input)) {
          return { issues: [{ message: "must be an object" }] };
        }
        const issues: Issue[] = [];
        const out: Record<string, unknown> = {};
        for (const [name, raw] of Object.entries(input)) {
          const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
          if (field === undefined) {
            issues.push({ message: "is not an argument", path: [name] });
            continue;
          }
          if (raw === undefined) continue;
          const read = readField(field, raw);
          if ("message" in read) {
            issues.push({ message: read.message, path: [name] });
          } else {
            out[name] = read.value;
          }
        }
        for (const name of required) {
          if (!(name in out) && !issues.some((i) => i.path?.[0] === name)) {
            issues.push({ message: "is required", path: [name] });
          }
        }
        return issues.length > 0
          ? { issues }
          : { value: out as OpsInputOf<F, R> };
      },
      jsonSchema: {
        input: () => schema,
        output: () => schema,
      },
    } as StandardSchemaV1<unknown, OpsInputOf<F, R>>["~standard"],
  };
}
