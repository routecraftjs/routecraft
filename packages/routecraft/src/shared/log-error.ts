type ErrorLike = { readonly message: string } & Readonly<
  Record<string, unknown>
>;

function isErrorLike(value: unknown): value is ErrorLike {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

/**
 * Serialize a logged error: `type`, `message` and `stack`, then the errors
 * of an aggregate and what else the error carries, such as its `rc` code.
 *
 * The message and the stack include those of its causes, since "Adapter
 * operation failed: the socket closed" says more than either half. A cause
 * that only repeats the message is left out of it: `processError` wraps an
 * arbitrary throw as `RC5001` with the thrown message as its own and the
 * original as the cause, and every adapter failure would read the same
 * sentence twice.
 *
 * The error itself is not changed.
 *
 * @returns The fields to print, or the value as it is when it is no error
 * @internal
 */
export function serializeError(error: unknown): unknown {
  return serialize(error, new Set());
}

/** @param within - The errors this one is a part of, so a cycle ends */
function serialize(error: unknown, within: Set<unknown>): unknown {
  if (!isErrorLike(error)) return error;
  within.add(error);
  const { constructor } = error as { constructor?: unknown };
  const printed: Record<string, unknown> = {
    type: typeof constructor === "function" ? constructor.name : error["name"],
    ...withCauses(error),
  };
  const part = (value: unknown): unknown =>
    within.has(value) ? "[Circular]" : serialize(value, within);
  if (Array.isArray(error["errors"])) {
    printed["aggregateErrors"] = error["errors"].map(part);
  }
  for (const key in error) {
    if (printed[key] !== undefined) continue;
    try {
      const value = error[key];
      if (key === "cause" && isErrorLike(value)) continue;
      printed[key] = part(value);
    } catch {
      printed[key] = "[Unreadable]";
    }
  }
  within.delete(error);
  return printed;
}

function withCauses(error: ErrorLike): { message: string; stack: string } {
  let message = error.message;
  let stack = stackOf(error);
  const seen = new Set<unknown>([error]);
  let last = error;
  for (;;) {
    const { cause: given } = last;
    // VError keeps its cause behind a method, and in its message already.
    const said = typeof given === "function";
    const cause: unknown = said ? given.call(last) : given;
    if (!isErrorLike(cause)) return { message, stack };
    if (seen.has(cause)) {
      return { message, stack: `${stack}\ncauses have become circular...` };
    }
    seen.add(cause);
    if (!said && cause.message !== last.message)
      message += `: ${cause.message}`;
    stack += `\ncaused by: ${stackOf(cause)}`;
    last = cause;
  }
}

function stackOf(error: ErrorLike): string {
  return typeof error["stack"] === "string" ? error["stack"] : "";
}
