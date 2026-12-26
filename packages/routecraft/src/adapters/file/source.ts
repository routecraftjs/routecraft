import * as fsp from "node:fs/promises";
import type { Source, CallableSource } from "../../operations/from.ts";
import type { FileOptions } from "./types.ts";
import type { ExchangeHeaders } from "../../exchange.ts";
import { FileHeaders } from "./types.ts";
import { forEachLine } from "../shared/line-reader.ts";
import { emitUnanswered } from "../shared/emit.ts";
import { throwFileError } from "../shared/fs-errors.ts";
import { staticSourcePathError } from "../shared/file-role-guards.ts";

/**
 * FileSourceAdapter implements the Source interface for reading files.
 * Reads the file once and emits its content as a string.
 * When chunked is true, emits one exchange per line.
 */
export class FileSourceAdapter<T = unknown> implements Source<string> {
  readonly adapterId = "routecraft.adapter.file";

  // Generic only so the factory can hand all three roles one options
  // object; the source honours a static string path alone.
  /**
   * @param options - File options
   * @param owner - Adapter named in errors; `csv()` reads through this class
   */
  constructor(
    private readonly options: FileOptions<T>,
    private readonly owner: string = "file",
  ) {}

  /**
   * Source implementation: subscribe to file content.
   * Reads the file once (or line-by-line when chunked).
   */
  subscribe: CallableSource<string> = async (sub) => {
    // Check if already aborted
    if (sub.signal.aborted) return;

    const {
      path: filePath,
      encoding = "utf-8",
      chunked = false,
    } = this.options;

    if (typeof filePath !== "string") {
      throw staticSourcePathError("file");
    }

    // Ready means "wired and able to produce", so signal before reading
    // rather than after the file is fully emitted.
    sub.ready();

    if (chunked) {
      try {
        await forEachLine(
          filePath,
          encoding,
          sub.signal,
          async (line, lineNumber) => {
            const headers: ExchangeHeaders = {
              [FileHeaders.LINE]: lineNumber,
              [FileHeaders.PATH]: filePath,
            } as ExchangeHeaders;
            try {
              await sub.emit({ message: line, headers });
            } catch (err) {
              // Pipeline failure for one line, not a file error: the route
              // boundary already emitted route:exchange:failed; keep reading
              // (matching json/jsonl/csv chunked semantics).
              if (sub.signal.aborted) return;
              sub.context.logger.debug(
                { err, path: filePath, line: lineNumber, adapter: "file" },
                "file adapter: pipeline failed for line; continuing",
              );
            }
          },
        );
      } catch (err) {
        if (sub.signal.aborted) return;
        throwFileError(this.owner, filePath, err);
      }
    } else {
      const content = await fsp
        .readFile(filePath, { encoding })
        .catch((err) => throwFileError(this.owner, filePath, err));

      // Check if aborted before emitting
      if (sub.signal.aborted) return;

      // Emit the content
      await emitUnanswered(sub, { message: content });
    }
  };
}
