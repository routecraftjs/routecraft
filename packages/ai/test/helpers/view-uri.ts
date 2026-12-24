import { expect } from "bun:test";

/** Matches a view's `ui://` URI as a listing carries it, under any version. */
export function listedView(uri: string): string {
  const literal = uri.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return expect.stringMatching(
    new RegExp(`^${literal}\\?v=[0-9a-f]{12}$`),
  ) as unknown as string;
}
