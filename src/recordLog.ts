// An append-only record of JSON lines in `~/.claude-code-byok/`, which a tool
// writes a line at a time and this extension only reads: the web searches and
// the auto mode checks a tool ran on Anthropic's API (see `./webSearches` and
// `./autoModeChecks`).

import * as fs from "fs";

// How far back a reader starts in a file it has not read before. The file only
// grows, while a line older than the retained history has nothing left to
// apply to, so a long-lived file is read from its tail. A line is some 350 to
// 450 bytes, so the tail still reaches back about ten thousand lines.
const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;

/**
 * One reader of a record, which remembers how far it has read, and yields
 * each line that `readLine` makes something of.
 *
 * Each reader starts at the beginning, or at the file's tail when the file is
 * long, so a leader that takes over reads every line again, and its caller is
 * what recognizes those already applied. A file replaced or cut short, as a
 * rotation leaves it, is read again the same way. A missing file yields
 * nothing, and is never created.
 */
export class RecordLog<T> {
  private offset = 0;
  private ino: number | undefined;
  // Set while the offset may sit inside a line, as it does after starting at
  // the tail, so that the partial line is passed over rather than misread.
  private midLine = false;

  constructor(
    private readonly file: string,
    private readonly readLine: (raw: unknown) => T | undefined,
  ) {}

  /** What the lines appended since the previous call record, in order. */
  readNew(): T[] {
    let size: number;
    try {
      const stat = fs.statSync(this.file);
      if (stat.ino !== this.ino || stat.size < this.offset) {
        this.ino = stat.ino;
        this.offset = Math.max(0, stat.size - MAX_BACKLOG_BYTES);
        this.midLine = this.offset > 0;
      }
      size = stat.size;
    } catch {
      this.ino = undefined;
      return [];
    }
    if (size <= this.offset) return [];
    const bytes = readRange(this.file, this.offset, size - this.offset);
    if (!bytes) return [];
    // Only whole lines are read. The writer appends a line at a time, so what
    // follows the last newline is a line still being written.
    let start = 0;
    if (this.midLine) {
      const nl = bytes.indexOf(0x0a);
      if (nl < 0) return [];
      start = nl + 1;
      this.midLine = false;
    }
    const end = bytes.lastIndexOf(0x0a);
    if (end < start) {
      this.offset += start;
      return [];
    }
    this.offset += end + 1;
    const out: T[] = [];
    for (const line of bytes.toString("utf8", start, end).split("\n")) {
      if (!line.trim()) continue;
      let item: T | undefined;
      try {
        item = this.readLine(JSON.parse(line));
      } catch {
        continue; // not a JSON line, which no writer of these formats appends
      }
      if (item) out.push(item);
    }
    return out;
  }
}

/** `length` bytes of `file` from `position`, or undefined if unreadable. */
function readRange(
  file: string,
  position: number,
  length: number,
): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, bytes, read, length - read, position + read);
      if (n <= 0) break;
      read += n;
    }
    return bytes.subarray(0, read);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** A string with something in it, trimmed, or undefined. */
export function textOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
