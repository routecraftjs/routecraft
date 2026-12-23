import { rcError } from "../../error.ts";

/**
 * What a parked run tells whoever made the call, on the `Deferred`
 * acknowledgment. Both are optional and are the application's own words:
 * the framework checks their form and never reads them.
 *
 * They are for the caller only: the run that parks writes them to no record,
 * event or log.
 */
export interface DeferNotice {
  /**
   * One sentence that says what the run waits for, such as "This waits for
   * a person's approval. Nothing has run yet."
   *
   * It leaves the application, and an agent that made the call keeps it in
   * its thread, so put nothing in it that the caller may not see. One line,
   * at most 500 characters.
   */
  readonly message?: string;
  /**
   * Where a person can follow it up: an absolute `http` or `https` link
   * without a user name or password, at most 2,048 characters. Never put a resume token in it: a model may
   * read it.
   */
  readonly url?: string;
}

const MAX_MESSAGE = 500;
const MAX_URL = 2_048;
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

/** What is wrong with a notice field, or `undefined` when it is fine. */
function faultOf(field: keyof DeferNotice, value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return "must be a non-empty string";
  }
  if (CONTROL.test(value)) {
    return "must be one line without control characters";
  }
  if (field === "message") {
    return value.length > MAX_MESSAGE
      ? `must be at most ${MAX_MESSAGE} characters`
      : undefined;
  }
  if (value.length > MAX_URL) return `must be at most ${MAX_URL} characters`;
  const url = /\s/.test(value) ? null : URL.parse(value);
  if (url === null || !["http:", "https:"].includes(url.protocol)) {
    return "must be an absolute http or https URL";
  }
  return url.username !== "" || url.password !== ""
    ? "must not carry a user name or password"
    : undefined;
}

/**
 * The notice a deferral was given, checked. Refused rather than cut: half a
 * sentence misleads the caller.
 *
 * @param call - How the author wrote the call, named in the refusal
 * @throws RC5003 when a field is not usable
 * @internal
 */
export function checkedNotice(given: DeferNotice, call: string): DeferNotice {
  return noticeFrom(given, (field, fault) => {
    throw rcError("RC5003", undefined, {
      message: `${call}: "${field}" ${fault}.`,
    });
  });
}

/**
 * The usable fields of a notice another application wrote. That run has
 * already parked, so a field that is not usable is left out.
 *
 * @internal
 */
export function readableNotice(given: DeferNotice): DeferNotice {
  return noticeFrom(given, () => undefined);
}

function noticeFrom(
  given: DeferNotice,
  refuse: (field: keyof DeferNotice, fault: string) => void,
): DeferNotice {
  const notice: { message?: string; url?: string } = {};
  for (const field of ["message", "url"] as const) {
    const value = given[field];
    if (value === undefined) continue;
    const fault = faultOf(field, value);
    if (fault === undefined) notice[field] = value;
    else refuse(field, fault);
  }
  return notice;
}
