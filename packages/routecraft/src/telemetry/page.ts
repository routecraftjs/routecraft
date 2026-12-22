/**
 * One page of a list. `next` is present when more rows follow; pass it back
 * as `cursor` to read them. A cursor belongs to the query that produced it.
 */
export interface TelemetryPage<T> {
  readonly items: T[];
  readonly next?: string;
}
