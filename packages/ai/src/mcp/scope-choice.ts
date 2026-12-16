import type { McpScopeChoice } from "./browser-identity.ts";
import type { McpScopeOption } from "./connect.ts";

/** One `connect({ scopes })` entry. */
type ScopeEntry = string | McpScopeOption;
type Declared = readonly ScopeEntry[] | undefined;

/** An RFC 6749 scope-token. @internal */
export const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

/**
 * An entry in its object form: a plain string is a required scope labelled
 * with its own name.
 *
 * @internal
 */
export function scopeOption(entry: ScopeEntry): McpScopeOption {
  return typeof entry === "string" ? { scope: entry } : entry;
}

/**
 * The scope names a `scopes` declaration asks for.
 *
 * @internal
 */
export function scopeNames(declared: Declared): string[] {
  return (declared ?? []).map((entry) => scopeOption(entry).scope);
}

/**
 * The scope names a person cannot leave out of their sign-in.
 *
 * @internal
 */
export function requiredScopes(declared: Declared): string[] {
  return (declared ?? [])
    .map(scopeOption)
    .filter((option) => option.optional !== true)
    .map((option) => option.scope);
}

/**
 * The scopes in an RFC 6749 space-separated `scope` value.
 *
 * @internal
 */
export function parseScope(value: string | undefined): string[] {
  return value?.split(/\s+/).filter(Boolean) ?? [];
}

/**
 * The `scope` parameter that asks for `scopes`, left out when there are
 * none.
 *
 * @internal
 */
export function scopeParam(scopes: readonly string[]): { scope?: string } {
  return scopes.length > 0 ? { scope: scopes.join(" ") } : {};
}

/**
 * The scopes a confirm screen offers for a client's declaration, or
 * `undefined` when it declares none a person may leave out.
 *
 * @internal
 */
export function scopeChoices(
  declared: Declared,
  held: readonly string[] | undefined,
  needed: readonly string[] | undefined,
): readonly McpScopeChoice[] | undefined {
  if (declared === undefined || !offersChoice(declared)) return undefined;
  return declared.map(scopeOption).map((option) => {
    return {
      scope: option.scope,
      label: option.label ?? option.scope,
      required: option.optional !== true,
      held: held?.includes(option.scope) ?? false,
      needed: needed?.includes(option.scope) ?? false,
    };
  });
}

/**
 * The scopes a sign-in asks the vendor for: every declared one when the
 * person made no choice, else the chosen set in declaration order.
 *
 * @returns `undefined` when the choice leaves out a required scope, names
 *   one the client does not declare, or is empty where the client declares
 *   scopes: no `scope` parameter would ask the vendor for its defaults,
 *   which are wider than nothing
 *
 * @internal
 */
export function chosenScopes(
  declared: Declared,
  choice: readonly string[] | undefined,
): readonly string[] | undefined {
  const names = scopeNames(declared);
  if (choice === undefined) return names;
  if (
    !Array.isArray(choice) ||
    choice.some((scope) => typeof scope !== "string" || !names.includes(scope))
  ) {
    return undefined;
  }
  if (requiredScopes(declared).some((scope) => !choice.includes(scope))) {
    return undefined;
  }
  const asked = names.filter((scope) => choice.includes(scope));
  return asked.length === 0 && names.length > 0 ? undefined : asked;
}

/**
 * Whether a declaration has a scope a person may leave out.
 *
 * @internal
 */
export function offersChoice(declared: Declared): boolean {
  return requiredScopes(declared).length < scopeNames(declared).length;
}
