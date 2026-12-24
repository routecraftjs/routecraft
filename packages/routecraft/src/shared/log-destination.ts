import { writeSync } from "node:fs";

const FULL = new Set(["EAGAIN", "EBUSY"]);
const RETRY_MS = 5;

/**
 * Write lines to an open file descriptor, each before the call returns, so
 * none is lost to a process that exits right after.
 *
 * Never throws. A full pipe is waited for, as a blocking write would. A pipe
 * nobody reads any more ends the logging. Any other failure, such as a full
 * disk, costs the line; the first of a row is said on stderr, and the next
 * line tries again.
 *
 * @internal
 */
export function destinationFor(fd: number): (line: string) => void {
  let closed = false;
  let failing = false;
  let torn = false;
  return (line) => {
    if (closed) return;
    let left: Uint8Array | string = torn ? `\n${line}` : line;
    try {
      for (;;) {
        const written = write(fd, left);
        const size: number =
          typeof left === "string" ? Buffer.byteLength(left) : left.length;
        torn = written < size;
        if (!torn) break;
        left = (typeof left === "string" ? Buffer.from(left) : left).subarray(
          written,
        );
      }
      failing = false;
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      closed = code === "EPIPE";
      if (!closed && !failing && fd !== 2) complain(message);
      failing = true;
    }
  };
}

function write(fd: number, data: Uint8Array | string): number {
  for (;;) {
    try {
      // The cast only picks an overload; either is written as it is.
      return writeSync(fd, data as Uint8Array);
    } catch (error) {
      if (!FULL.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      Atomics.wait(PAUSE, 0, 0, RETRY_MS);
    }
  }
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

function complain(reason: string): void {
  try {
    writeSync(2, `Log lines could not be written: ${reason}\n`);
  } catch {
    // Nowhere is left to say it.
  }
}
