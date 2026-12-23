import { type Deferred, isDeferred } from "@routecraft/routecraft";

/**
 * The downstream acknowledgment a tool result carries, or `undefined`, read
 * before the result enters a model or an inbox because the acknowledgment
 * holds a live resume token.
 *
 * Read in each form a result arrives in: the value itself; the `{ result }`
 * envelope the 2025 MCP revision puts around a union; and JSON text, which is
 * all a remote tool without a declared output sends. Other keys are ignored,
 * so a field a later release adds cannot let the token through.
 *
 * @internal
 */
export function downstreamDeferred(value: unknown): Deferred | undefined {
  const read = typeof value === "string" ? parsedObject(value) : value;
  if (isAcknowledgment(read)) return read;
  if (typeof read !== "object" || read === null) return undefined;
  const { result } = read as { result?: unknown };
  return Object.keys(read).length === 1 && isAcknowledgment(result)
    ? result
    : undefined;
}

function isAcknowledgment(value: unknown): value is Deferred {
  if (isDeferred(value)) return true;
  if (typeof value !== "object" || value === null) return false;
  const { status, deferralId, token } = value as Partial<Deferred>;
  return (
    status === "deferred" &&
    typeof deferralId === "string" &&
    typeof token === "string"
  );
}

function parsedObject(text: string): unknown {
  // A large text result that cannot hold one is not parsed.
  if (!text.includes('"deferralId"')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
