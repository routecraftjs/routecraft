import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { extname, join, sep } from "node:path";
import { rcError } from "../../error";

/** Content types by extension; `types` merges over it. */
export const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

/** Content coding of a precompressed sibling, and the suffix it is stored under. */
export type SiteEncoding = "br" | "gzip";
const SIBLINGS: ReadonlyArray<readonly [SiteEncoding, string]> = [
  ["br", ".br"],
  ["gzip", ".gz"],
];

/** The name a precompressed sibling would hide, before any existence check. */
function siblingCandidate(rel: string): string | undefined {
  for (const [, suffix] of SIBLINGS) {
    if (rel.endsWith(suffix) && rel.length > suffix.length) {
      return rel.slice(0, -suffix.length);
    }
  }
  return undefined;
}

/** One encoding of one file: its size, its ETag, and its bytes when held. */
export interface SiteVariant {
  readonly size: number;
  readonly etag: string;
  readonly absPath: string;
  readonly bytes?: Uint8Array;
}

/** A file the site can answer with, in every encoding it has. */
export interface SiteFile {
  /** Path relative to `dir`, `/`-separated. */
  readonly file: string;
  readonly contentType: string;
  readonly identity: SiteVariant;
  readonly encodings: Partial<Record<SiteEncoding, SiteVariant>>;
}

/**
 * Where a site's files come from: memory filled at start, or the disk on
 * every request. Paths are relative to `dir` and already checked against
 * traversal and the exclusion list by the caller.
 */
export interface SiteStore {
  /** The file at `rel`, or `undefined` for a missing file or a directory. */
  file(rel: string): Promise<SiteFile | undefined>;
  /** Whether `rel` is a directory (`""` is `dir` itself). */
  isDirectory(rel: string): Promise<boolean>;
  /** The bytes of one variant. */
  read(variant: SiteVariant): Promise<Uint8Array>;
}

/**
 * A glob over `/`-separated relative paths: `*` matches within a segment,
 * `**` across segments (`**\/` also matches no directory at all).
 */
export function compileGlob(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** Whether `rel` or any directory above it matches one of `globs`. */
function matchesAny(
  rel: string,
  globs: readonly RegExp[],
  withParents: boolean,
): boolean {
  if (globs.length === 0) return false;
  if (globs.some((glob) => glob.test(rel))) return true;
  if (!withParents) return false;
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    if (globs.some((glob) => glob.test(parent))) return true;
  }
  return false;
}

/**
 * Whether `rel` is never served: it, a directory above it, or the file it
 * would be a precompressed sibling of matches `exclude`, so `x.js.map.gz`
 * stays hidden with `x.js.map`.
 */
export function isExcluded(rel: string, exclude: readonly RegExp[]): boolean {
  if (matchesAny(rel, exclude, true)) return true;
  const base = siblingCandidate(rel);
  return base !== undefined && matchesAny(base, exclude, true);
}

/** Content type for a file name, `types` first, then the built-in table. */
export function contentTypeOf(
  file: string,
  types: Readonly<Record<string, string>>,
): string {
  const ext = extname(file).toLowerCase();
  return types[ext] ?? CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function strongEtag(bytes: Uint8Array, encoding: string): string {
  const digest = createHash("sha256").update(bytes).digest().subarray(0, 16);
  return `"${digest.toString("base64url")}-${encoding}"`;
}

function weakEtag(size: number, mtimeMs: number, encoding: string): string {
  return `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}-${encoding}"`;
}

function inside(root: string, abs: string): boolean {
  return abs === root || abs.startsWith(root + sep);
}

/** What the loaders share: the options that decide which files exist. */
export interface SiteFileRules {
  readonly exclude: readonly RegExp[];
  readonly precompressed: boolean;
  readonly types: Readonly<Record<string, string>>;
}

/**
 * Resolve `dir` to the real directory the site serves, so a symlink inside
 * it that points outside can be told apart.
 *
 * @throws RC5073 when the directory is missing, unreadable or not a directory
 */
export async function resolveRoot(dir: string): Promise<string> {
  try {
    const root = await realpath(dir);
    if (!(await stat(root)).isDirectory()) {
      throw new Error(`${dir} is not a directory`);
    }
    return root;
  } catch (cause) {
    throw rcError("RC5073", cause, {
      message: `site(): directory ${dir} is missing or unreadable. Run the client build first, or point dir at its output.`,
    });
  }
}

/** A file or folder below the root that could not be read while loading the site. */
function unreadable(root: string, cause: unknown): Error {
  return rcError("RC5073", cause, {
    message: `site(): could not read the files below ${root}. Check their permissions, or that the build did not change them while loading.`,
  });
}

/** A file found below the root: its real path and its size. */
interface Found {
  readonly abs: string;
  readonly size: number;
}

/**
 * Every file below `root`, keyed by the path a request names, following
 * symlinks that stay inside `root` and skipping those that leave it. A file
 * reached through a linked directory is keyed under the link's name.
 *
 * @throws RC5073 when a folder or file below `root` cannot be read
 */
async function walk(root: string): Promise<Map<string, Found>> {
  const files = new Map<string, Found>();
  const visit = async (
    abs: string,
    prefix: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    if (ancestors.has(abs)) return;
    const path = new Set(ancestors).add(abs);
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      let target = join(abs, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          target = await realpath(target);
        } catch {
          continue;
        }
        if (!inside(root, target)) continue;
      }
      const info = await stat(target);
      const rel = prefix + entry.name;
      if (info.isDirectory()) {
        await visit(target, `${rel}/`, path);
      } else if (info.isFile()) {
        files.set(rel, { abs: target, size: Number(info.size) });
      }
    }
  };
  try {
    await visit(root, "", new Set());
  } catch (cause) {
    throw unreadable(root, cause);
  }
  return files;
}

/** HTML files below `root`, for the inline-script scan. */
export async function htmlFiles(
  root: string,
  rules: SiteFileRules,
): Promise<Array<{ file: string; absPath: string }>> {
  const files = await walk(root);
  return [...files]
    .filter(
      ([rel]) =>
        !isExcluded(rel, rules.exclude) &&
        contentTypeOf(rel, rules.types).startsWith("text/html"),
    )
    .map(([file, { abs }]) => ({ file, absPath: abs }));
}

/**
 * Read every servable file into memory once, with its ETags and its
 * precompressed siblings.
 *
 * @throws RC5073 when the total exceeds `maxBytes`, naming the five largest,
 *   or when a file cannot be read
 */
export async function loadIntoMemory(
  root: string,
  rules: SiteFileRules,
  maxBytes: number,
): Promise<SiteStore> {
  const found = await walk(root);
  const servable = [...found.keys()].filter(
    (rel) => !isExcluded(rel, rules.exclude),
  );
  const total = servable.reduce((sum, rel) => sum + found.get(rel)!.size, 0);
  if (total > maxBytes) {
    const largest = servable
      .map((file) => ({ file, size: found.get(file)!.size }))
      .sort((a, b) => b.size - a.size)
      .slice(0, 5)
      .map(({ file, size }) => `${file} (${size} bytes)`)
      .join(", ");
    throw rcError("RC5073", undefined, {
      message: `site(): ${root} holds ${total} bytes, above maxBytes ${maxBytes}. Largest: ${largest}. Raise maxBytes, move media to a CDN, or use load: "request".`,
    });
  }
  const bytesOf = new Map<string, Uint8Array>();
  try {
    for (const rel of servable) {
      bytesOf.set(rel, new Uint8Array(await readFile(found.get(rel)!.abs)));
    }
  } catch (cause) {
    throw unreadable(root, cause);
  }

  const files = new Map<string, SiteFile>();
  const directories = new Set<string>([""]);
  for (const rel of servable) {
    const base = rules.precompressed ? siblingCandidate(rel) : undefined;
    if (base !== undefined && found.has(base)) continue;
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      directories.add(parts.slice(0, i).join("/"));
    }
    const identityBytes = bytesOf.get(rel)!;
    const encodings: Partial<Record<SiteEncoding, SiteVariant>> = {};
    if (rules.precompressed) {
      for (const [encoding, suffix] of SIBLINGS) {
        const sibling = bytesOf.get(rel + suffix);
        if (sibling === undefined) continue;
        encodings[encoding] = {
          size: sibling.byteLength,
          etag: strongEtag(sibling, encoding),
          absPath: found.get(rel + suffix)!.abs,
          bytes: sibling,
        };
      }
    }
    files.set(rel, {
      file: rel,
      contentType: contentTypeOf(rel, rules.types),
      identity: {
        size: identityBytes.byteLength,
        etag: strongEtag(identityBytes, "identity"),
        absPath: found.get(rel)!.abs,
        bytes: identityBytes,
      },
      encodings,
    });
  }

  return {
    file: (rel) => Promise.resolve(files.get(rel)),
    isDirectory: (rel) => Promise.resolve(directories.has(rel)),
    read: (variant) => Promise.resolve(variant.bytes!),
  };
}

/**
 * Serve from the disk on every request, for a directory rewritten while the
 * app runs. ETags are weak, from size and modification time.
 */
export function diskStore(root: string, rules: SiteFileRules): SiteStore {
  const resolveInside = async (
    rel: string,
  ): Promise<{ abs: string; info: Stats } | undefined> => {
    try {
      const abs = await realpath(join(root, ...rel.split("/")));
      if (!inside(root, abs)) return undefined;
      return { abs, info: await stat(abs) };
    } catch {
      return undefined;
    }
  };
  const isFile = async (rel: string): Promise<boolean> =>
    (await resolveInside(rel))?.info.isFile() === true;

  return {
    async file(rel) {
      const found = await resolveInside(rel);
      if (found === undefined || !found.info.isFile()) return undefined;
      const base = rules.precompressed ? siblingCandidate(rel) : undefined;
      if (base !== undefined && (await isFile(base))) return undefined;
      const encodings: Partial<Record<SiteEncoding, SiteVariant>> = {};
      if (rules.precompressed) {
        for (const [encoding, suffix] of SIBLINGS) {
          const sibling = await resolveInside(rel + suffix);
          if (sibling === undefined || !sibling.info.isFile()) continue;
          encodings[encoding] = {
            size: Number(sibling.info.size),
            etag: weakEtag(
              Number(sibling.info.size),
              Number(sibling.info.mtimeMs),
              encoding,
            ),
            absPath: sibling.abs,
          };
        }
      }
      return {
        file: rel,
        contentType: contentTypeOf(rel, rules.types),
        identity: {
          size: Number(found.info.size),
          etag: weakEtag(
            Number(found.info.size),
            Number(found.info.mtimeMs),
            "identity",
          ),
          absPath: found.abs,
        },
        encodings,
      };
    },
    async isDirectory(rel) {
      return (await resolveInside(rel))?.info.isDirectory() === true;
    },
    async read(variant) {
      return new Uint8Array(await readFile(variant.absPath));
    },
  };
}
