import type { McpScopeChoice } from "./browser-identity.ts";
import { requiredScopes, scopeNames, type McpScopeOption } from "./connect.ts";

type Declared = readonly (string | McpScopeOption)[] | undefined;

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
  return declared.map((entry) => {
    const option = typeof entry === "string" ? { scope: entry } : entry;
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
 * @returns `undefined` when the choice leaves out a required scope or names
 *   one the client does not declare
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
  return names.filter((scope) => choice.includes(scope));
}

/**
 * Whether a declaration has a scope a person may leave out.
 *
 * @internal
 */
export function offersChoice(declared: Declared): boolean {
  return requiredScopes(declared).length < scopeNames(declared).length;
}
