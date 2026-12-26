import type { Subscription } from "../../operations/from.ts";
import { refusedBy } from "../../pipeline/settlement.ts";

/**
 * Emit one message from a source that has nobody to answer, for a source
 * that lets a failed run end it. A run the route itself refused is an
 * answer, not a failure of the source, so it resolves instead of rejecting.
 *
 * @internal
 */
export async function emitUnanswered<T>(
  sub: Subscription<T>,
  message: Parameters<Subscription<T>["emit"]>[0],
): Promise<void> {
  try {
    await sub.emit(message);
  } catch (error) {
    if (refusedBy(error)?.routeId !== sub.meta.routeId) throw error;
  }
}
