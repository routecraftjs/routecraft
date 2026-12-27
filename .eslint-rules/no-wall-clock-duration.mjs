/**
 * ESLint rule against measuring time with the wall clock in framework source.
 *
 * `Date.now() - start` is wrong, and can be negative, when the system clock
 * is set in between. `startTimer()` and `performance.now()` read a clock that
 * only moves forward.
 *
 * Reported: a subtraction of two values that both come from the current time
 * (`Date.now()`, `new Date()`, or a `const` initialised with one), and the
 * current time minus anything that is not plainly a length. A length is a
 * number, a CONSTANT_NAME or a product, so a cutoff such as
 * `Date.now() - RETENTION_MS` stays allowed, as does the time left until a
 * stored expiry, `expiresAt - Date.now()`.
 *
 * Not seen: a reading kept in a `let` or a property, passed as an argument,
 * rounded or divided, and a deadline compared with `<`.
 */

const isDate = (node) => node.type === "Identifier" && node.name === "Date";

/** `Date.now()` or `new Date()`. */
function isReading(node) {
  if (node.type === "NewExpression") {
    return isDate(node.callee) && node.arguments.length === 0;
  }
  return isCallOf(node, ["now"]) && isDate(node.callee.object);
}

function isCallOf(node, names) {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.property.type === "Identifier" &&
    names.includes(node.callee.property.name)
  );
}

function isLength(node) {
  return (
    node.type === "Literal" ||
    (node.type === "Identifier" && /^[A-Z][A-Z0-9_]*$/.test(node.name)) ||
    (node.type === "BinaryExpression" && ["*", "/"].includes(node.operator))
  );
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Ban durations computed from the wall clock.",
      recommended: true,
    },
    schema: [],
    messages: {
      wallClockDuration:
        "A duration taken from the wall clock is wrong when the clock is set in between. Use startTimer() from packages/routecraft/src/shared/timer.ts (other packages import it from @routecraft/routecraft/internal), or performance.now().",
    },
  },
  create(context) {
    const initOf = (node) => {
      let scope = context.sourceCode.getScope(node);
      while (scope !== null) {
        const definition = scope.set.get(node.name)?.defs[0]?.node;
        if (definition !== undefined) {
          return definition.type === "VariableDeclarator" &&
            definition.parent.kind === "const"
            ? definition.init
            : undefined;
        }
        scope = scope.upper;
      }
      return undefined;
    };
    /** Read directly, through a `const` that holds a reading, or as the number of either. */
    const isNow = (node, seen = new Set()) => {
      // `const now = now` parses, and would go round for ever.
      if (seen.has(node)) return false;
      seen.add(node);
      if (isReading(node)) return true;
      if (isCallOf(node, ["getTime", "valueOf"])) {
        return isNow(node.callee.object, seen);
      }
      const init = node.type === "Identifier" ? initOf(node) : undefined;
      return init != null && isNow(init, seen);
    };
    /** The current time, or a point set from it such as `Date.now() + wait`. */
    const isFromNow = (node) => {
      if (isNow(node)) return true;
      const init = node.type === "Identifier" ? initOf(node) : node;
      return (
        init?.type === "BinaryExpression" &&
        ["+", "-"].includes(init.operator) &&
        (isNow(init.left) || isNow(init.right))
      );
    };
    return {
      BinaryExpression(node) {
        if (node.operator !== "-") return;
        const { left, right } = node;
        if (
          (isNow(left) && !isLength(right)) ||
          (isFromNow(left) && isFromNow(right))
        ) {
          context.report({ node, messageId: "wallClockDuration" });
        }
      },
    };
  },
};
