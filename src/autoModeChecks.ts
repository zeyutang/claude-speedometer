// Auto mode check records: a third vendor-neutral record in
// `~/.claude-code-byok/`, for a cost that no telemetry event carries.
//
// In auto mode, Claude Code asks each request for Anthropic's server-side
// check of the tool calls in its reply (the request's `safeguards` field),
// which a provider serving another model has no way to run. A tool serving
// Claude Code on such a provider can answer it all the same: it asks
// Anthropic's API to judge each tool call the model made, and hands the
// verdicts back in the reply's `safeguard_results`, as Anthropic's server does
// for a Claude model. Anthropic bills the tool for that call, while Claude
// Code made no request of its own, so its telemetry has nothing to report.
//
// So a tool that runs such a check can append one line per check to
// `auto-mode-checks.jsonl`, giving the session's id (the `session.id` Claude
// Code's telemetry reports, which it also sends with each request), when the
// check ended, the model Anthropic ran it on, its token counts and what
// Anthropic billed for it. No event names the check, so it is joined to its
// turn by session and time: the check ran while the request whose reply
// carried its verdict was still open, and Claude Code reports that request
// only once it has ended (see `Aggregator`). The file is append-only, read
// here incrementally and never written, and it holds no tool input,
// conversation, key or account.

import * as path from "path";
import { RECORDS_DIR } from "./byokRecords";
import { RequestTokens, isCount } from "./pricing";
import { RecordLog, textOf } from "./recordLog";

const LOG_FILE = path.join(RECORDS_DIR, "auto-mode-checks.jsonl");

/** One check, as its line records it, once validated. */
export interface AutoModeCheck {
  /** What keeps the check from being counted twice: Anthropic's id for its
   *  request, or where the reply gave none, its session, its time as written
   *  and its model, joined by spaces. */
  key: string;
  /** The session the check ran for, as Claude Code's telemetry reports it in
   *  `session.id`. */
  sessionId: string;
  /** When the check ended, in epoch ms. */
  atMs: number;
  /** The model Anthropic ran the check on, and billed it as. */
  model: string;
  /** Its token counts, as Anthropic reported them. */
  tokens: RequestTokens;
  /** What Anthropic billed for it, in USD, or undefined where the tool knew
   *  no rate for its model. */
  costUsd?: number;
}

/** Where the checks come from. A test stands in its own. */
export interface AutoModeCheckSource {
  /** The checks recorded since the previous call, in the order recorded. */
  readNew(): AutoModeCheck[];
}

/** A source that never has a check, for an aggregator that reads none. */
export const NO_AUTO_MODE_CHECKS: AutoModeCheckSource = { readNew: () => [] };

/** One reader of the auto mode check file (see `RecordLog`). */
export class AutoModeCheckLog
  extends RecordLog<AutoModeCheck>
  implements AutoModeCheckSource
{
  constructor(file: string = LOG_FILE) {
    super(file, readAutoModeCheck);
  }
}

/**
 * One line's check, or undefined if this build cannot use it: a version other
 * than 1, or a line missing what counting it takes, which is its time, its
 * session, its model and a `usage` object. A token count that is missing or
 * not a count reads as none. A cost that is not a figure in USD reads as the
 * null a tool writes where it knows no rate, so the check counts as unpriced,
 * never as free. A request id that is missing, empty or not a string reads as
 * the null a tool writes where the reply gave none. The model the session's
 * own request named, the verdict and why there was none are not read.
 */
export function readAutoModeCheck(raw: unknown): AutoModeCheck | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) return undefined;
  const at = textOf(o.at);
  const atMs = at ? Date.parse(at) : NaN;
  const sessionId = textOf(o.sessionId);
  const model = textOf(o.model);
  const usage = o.usage;
  if (
    !at ||
    !Number.isFinite(atMs) ||
    !sessionId ||
    !model ||
    !usage ||
    typeof usage !== "object" ||
    Array.isArray(usage)
  ) {
    return undefined;
  }
  const u = usage as Record<string, unknown>;
  const count = (n: unknown): number => (isCount(n) ? n : 0);
  const costUsd = o.costUsd;
  return {
    key: textOf(o.requestId) ?? `${sessionId} ${at} ${model}`,
    sessionId,
    atMs,
    model,
    tokens: [
      count(u.input_tokens),
      count(u.output_tokens),
      count(u.cache_read_input_tokens),
      count(u.cache_creation_input_tokens),
    ],
    costUsd:
      typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0
        ? costUsd
        : undefined,
  };
}
