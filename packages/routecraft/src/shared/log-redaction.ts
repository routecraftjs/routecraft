const HIDDEN = "[Redacted]";

/** What the paths say about one place in a line. */
interface Node {
  /** A path ends here: the whole value is hidden. */
  hidden: boolean;
  readonly keys: Map<string, Node>;
  /** What `*` says about every key or item here. */
  every: Node | undefined;
}

/**
 * The redaction paths of a logger, read once into a tree so that a line only
 * pays for the keys it has.
 *
 * @internal
 */
export class Redaction {
  readonly #root = node();

  /** @throws When a path cannot be read */
  constructor(paths: readonly string[]) {
    for (const path of paths) {
      let at = this.#root;
      for (const key of keysOf(path)) at = step(at, key);
      at.hidden = true;
    }
  }

  /**
   * The value to print for a field of the line, with what the paths name
   * replaced. The value itself is never changed: what is on the way to a
   * hidden key is copied, the rest is shared.
   */
  apply(key: string, value: unknown): unknown {
    return child(this.#root, key, value, "");
  }
}

function node(): Node {
  return { hidden: false, keys: new Map(), every: undefined };
}

function step(at: Node, key: string): Node {
  if (key === "*") return (at.every ??= node());
  let next = at.keys.get(key);
  if (next === undefined) at.keys.set(key, (next = node()));
  return next;
}

/** @param own - The key `toJSON` is given: none at the top of a field */
function child(at: Node, key: string, value: unknown, own = key): unknown {
  const named = at.keys.get(key);
  const kept = named === undefined ? value : redacted(named, value, own);
  return at.every === undefined ? kept : redacted(at.every, kept, own);
}

function redacted(at: Node, value: unknown, own: string): unknown {
  if (at.hidden) return HIDDEN;
  if (value === null || typeof value !== "object") return value;
  // What is printed is what `toJSON` returns, so that is what is searched.
  // Bun's `Headers` keep a credential nowhere else.
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === "function") {
    const printed: unknown = toJSON.call(value, own);
    if (printed === null || typeof printed !== "object") return printed;
    value = printed;
  }
  const source = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  const visit = (key: string): void => {
    const before = source[key];
    const after = child(at, key, before);
    if (after === before) return;
    copy ??= (Array.isArray(source) ? [...source] : { ...source }) as Record<
      string,
      unknown
    >;
    copy[key] = after;
  };
  if (at.every !== undefined) {
    for (const key of Object.keys(source)) visit(key);
  } else {
    for (const key of at.keys.keys()) {
      // Not enumerable means not printed, and a copy must not add it.
      if (Object.prototype.propertyIsEnumerable.call(source, key)) visit(key);
    }
  }
  return copy ?? source;
}

/**
 * The keys a path names, from the top of the line: plain names joined with
 * dots, and any other name in brackets, with or without quotes.
 *
 * @throws When it cannot be read
 */
function keysOf(path: string): string[] {
  const refuse = (): never => {
    throw new Error(`Invalid redaction path (${path})`);
  };
  if (typeof path !== "string" || path.includes("..") || path.includes(",")) {
    refuse();
  }
  const keys: string[] = [];
  let at = 0;
  while (at < path.length) {
    if (path[at] === ".") {
      at += 1;
      continue;
    }
    const segment = SEGMENT.exec(path.slice(at));
    if (segment === null) return refuse();
    const [text, name, doubled, single, back, bare] = segment;
    keys.push(name ?? doubled ?? single ?? back ?? bare ?? "");
    at += text.length;
  }
  if (keys.length === 0) refuse();
  return keys;
}

const SEGMENT =
  /^(?:([^.[\]]+)|\["([^"]*)"\]|\['([^']*)'\]|\[`([^`]*)`\]|\[([^[\]"'`]*)\])/;
