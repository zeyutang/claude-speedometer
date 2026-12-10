// Web-search records: a second vendor-neutral record in `~/.claude-code-byok/`,
// for a cost that Claude Code reports against the wrong biller.
//
// On a third-party endpoint, a tool can answer Claude Code's WebSearch with a
// search of its own on Anthropic's API, which the endpoint has no way to run.
// Claude Code's telemetry then reports the request on the session's endpoint,
// under the model the reply named, where no rate covers it and it reads as
// unpriced, or as priced at that endpoint's rate for the model. Its `cost_usd`
// is no better, pricing the request as one to the model the request named,
// which on such an endpoint it seldom recognizes, so at its default model's
// rate. Anthropic billed the search, at the search model's rates plus a fee for
// each search.
//
// So a tool that runs such a search can append one line per search to
// `web-searches.jsonl`, giving what Anthropic billed and the request's id, the
// `request-id` that Anthropic answered with and Claude Code's telemetry reports
// as the request's `request_id`. The id is the only join: the line's session
// and the model Claude Code's request named are not read. The file is
// append-only, read here incrementally and never written, and it holds no
// query, key or account.
//
// A line can also give the effort level the search ran at, as the tool asked
// Anthropic for it, which then labels the search in place of the `effort`
// Claude Code reports. That one is the level Claude Code put on its own
// request, which it sets for the model the request named, while the tool can
// run the search on another model and at another level, and Anthropic's reply
// does not report the level.

import * as fs from "fs";
import * as path from "path";
import { RECORDS_DIR } from "./byokRecords";
import { isCount } from "./pricing";

const LOG_FILE = path.join(RECORDS_DIR, "web-searches.jsonl");

// How far back a reader starts in a file it has not read before. The file only
// grows, while a line older than the retained history has no request left to
// apply to, so a long-lived file is read from its tail. A line is some 350
// bytes, so the tail still reaches back about ten thousand searches.
const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;

/** One search, as its line records it, once validated. */
export interface WebSearch {
  /** Anthropic's id for the request, which Claude Code's telemetry reports as
   *  the request's `request_id`. */
  requestId: string;
  /** When the search ended, in epoch ms. */
  atMs: number;
  /** The model Anthropic ran the search on, and billed it as. */
  model: string;
  /** The effort level the search ran at, as the tool asked Anthropic for it,
   *  where the line gives one. */
  effort?: string;
  /** How many searches the request ran. */
  searches: number;
  /** What Anthropic billed for the request, in USD. */
  costUsd: number;
}

/** Where the searches come from. A test stands in its own. */
export interface WebSearchSource {
  /** The searches recorded since the previous call, in the order recorded. */
  readNew(): WebSearch[];
}

/** A source that never has a search, for an aggregator that reads none. */
export const NO_WEB_SEARCHES: WebSearchSource = { readNew: () => [] };

/**
 * One reader of the web-search file, which remembers how far it has read.
 *
 * Each reader starts at the beginning, or at the file's tail when the file is
 * long, so a leader that takes over reads every search again, and its caller
 * is what recognizes those already applied. A file replaced or cut short, as a
 * rotation leaves it, is read again the same way. A missing file yields
 * nothing, and is never created.
 */
export class WebSearchLog implements WebSearchSource {
  private offset = 0;
  private ino: number | undefined;
  // Set while the offset may sit inside a line, as it does after starting at
  // the tail, so that the partial line is passed over rather than misread.
  private midLine = false;

  constructor(private readonly file: string = LOG_FILE) {}

  readNew(): WebSearch[] {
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
    const out: WebSearch[] = [];
    for (const line of bytes.toString("utf8", start, end).split("\n")) {
      if (!line.trim()) continue;
      let search: WebSearch | undefined;
      try {
        search = readWebSearch(JSON.parse(line));
      } catch {
        continue; // not a JSON line, which no writer of this format appends
      }
      if (search) out.push(search);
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

/**
 * One line's search, or undefined if this build cannot use it: a version other
 * than 1, or a line missing what applying it takes, which is its request id,
 * its time, its model and its cost. The token counts that move with the search
 * are the ones its request reported, so the line's own are not read, and a
 * search count that is not one reads as none. An effort level that is missing,
 * empty or not a string reads as none, and the line applies all the same.
 */
export function readWebSearch(raw: unknown): WebSearch | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) return undefined;
  const requestId = text(o.requestId);
  const model = text(o.model);
  const atMs = typeof o.at === "string" ? Date.parse(o.at) : NaN;
  const costUsd = typeof o.costUsd === "number" ? o.costUsd : NaN;
  if (
    !requestId ||
    !model ||
    !Number.isFinite(atMs) ||
    !(costUsd >= 0 && Number.isFinite(costUsd))
  ) {
    return undefined;
  }
  const usage = o.usage as { web_search_requests?: unknown } | undefined;
  const searches = usage?.web_search_requests;
  return {
    requestId,
    atMs,
    model,
    effort: text(o.effort),
    searches: isCount(searches) ? searches : 0,
    costUsd,
  };
}

/** A string with something in it, trimmed, or undefined. */
function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
